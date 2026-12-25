// #334, #353: a chat Retry (useChat's regenerate) resends the trailing user
// turn, which the first request already stored. The route against the REAL AI
// SDK streamText and an offline mock model, over an in-memory messages table,
// so each case counts the rows a pair of requests leaves behind. The SQL's
// user and conversation scoping is held by tests/integration/chat-turns.pg.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { randomUUID } from 'node:crypto'
import type { MockLanguageModelV4 } from 'ai/test'

type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type LanguageModelV4StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never

interface StoredRow {
  readonly id: string
  readonly clientMessageId?: string | null
  readonly conversationId: string
  readonly role: string
  readonly content: unknown
  readonly seq: number
}

// A calendar row as the retry guard's reads see it, dated on the rows' clock.
interface SavedRow {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly location: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
}

const { store, model, afterTasks } = vi.hoisted(() => ({
  // Rows in insert order; seq stands in for created_at. `failReplyInserts`
  // assistant inserts throw before the next one stores; `failExtract` makes
  // reading the reply's text throw (#886); `failCutOffInserts` cut-off marker
  // inserts throw (#894).
  store: {
    rows: [] as StoredRow[],
    seq: 0,
    failReplyInserts: 0,
    failExtract: false,
    failCutOffInserts: 0,
    // One entry per full-row (history) read: whether it left markers out.
    historyReads: [] as Array<{ readonly skipCutOffs: boolean }>,
    calendar: [] as SavedRow[],
    // The one clock of every row: a second a tick, from the question's day.
    dateOf: (seq: number): Date => new Date(Date.UTC(2026, 5, 8, 12, 0, seq)),
  },
  // One entry per provider call: the parts it streams, or an error it throws.
  // An ABORT entry in parts is the turn's deadline passing there (#894): the
  // parts before it stream, then `deadline` aborts the turn.
  model: {
    plan: [] as Array<{ parts?: unknown[]; throws?: Error }>,
    calls: 0,
    deadline: new AbortController(),
  },
  // Work handed to after(), so a request is drained only once it has settled.
  afterTasks: [] as unknown[],
}))
const ABORT = 'ABORT'
// The connection to the model lost there: the provider stream itself throws.
const DROP = 'DROP'

// An in-memory db: the conversation guard always finds the caller's live
// conversation; every limited messages read returns the newest rows first, as
// its `orderBy(desc(createdAt))` asks, with the projection's columns. The
// history read (readReplayHistory, awaited with no limit) returns, oldest
// first, every row from its window's first question on, as its SQL does
// (#898, cybond-specs#52): with N rows with text, R the window's rows and B
// its block (its SQL's third and fourth params), the cut is the
// max(0, ceil((N - R) / B)) * B-th of them, moved back to the nearest user
// row that is no card line (its sixth to eighth params are the prefixes), or else
// the first row with text. A read whose
// condition names the cut-off role (#894) leaves those rows out, as its SQL
// does; no other condition is applied. A row stored with no id
// gets one, as the column's default does. An insert that skips a conflict
// (#878) stores nothing when a row of its conversation already holds its
// client message id, as the unique index on the two does; it runs when its
// result is awaited, as a drizzle query does.
vi.mock('@/db', async () => {
  const schema = await import('@/db/schema')
  const { randomUUID } = await import('node:crypto')
  const { PgDialect } = await import('drizzle-orm/pg-core')
  const { CUT_OFF_ROLE } = await import('@/lib/chat/cut-off')
  const paramsOf = (condition: unknown): unknown[] =>
    new PgDialect().sqlToQuery(condition as never).params
  // `content #>> '{}' <> ''`: a string with text, or any structured row.
  const hasText = (row: StoredRow): boolean => row.content !== ''
  const replayWindow = (params: unknown[], skipCutOffs: boolean): unknown[] => {
    const rows = [...store.rows]
      .filter((row) => !skipCutOffs || row.role !== CUT_OFF_ROLE)
      .sort((a, b) => a.seq - b.seq)
    const counted = rows.filter(hasText)
    const [windowRows, block] = params.slice(2, 4) as [number, number]
    const prefixes = params.slice(5, 8) as string[]
    const cut = Math.max(0, Math.ceil((counted.length - windowRows) / block)) * block
    const question = counted
      .slice(0, cut + 1)
      .findLast(
        (row) =>
          row.role === 'user' && !prefixes.some((prefix) => String(row.content).startsWith(prefix)),
      )
    const start = (question ?? counted[0])?.seq ?? Infinity
    return rows
      .filter((row) => row.seq >= start)
      .map((row) => ({ ...row, seq: undefined, createdAt: store.dateOf(row.seq) }))
  }
  const newestFirst = (
    n: number,
    projection: Record<string, unknown> | undefined,
    skipCutOffs: boolean,
  ): unknown[] =>
    [...store.rows]
      .filter((row) => !skipCutOffs || row.role !== CUT_OFF_ROLE)
      .sort((a, b) => b.seq - a.seq)
      .slice(0, n)
      .map((row) =>
        projection
          ? Object.fromEntries(Object.keys(projection).map((key) => [key, row[key as 'id']]))
          : { ...row, seq: undefined },
      )
  return {
    db: {
      query: { users: { findFirst: vi.fn().mockResolvedValue({ timezone: 'UTC' }) } },
      insert: (table: unknown) => ({
        values: (row: Omit<StoredRow, 'seq' | 'id'> & { id?: string }) => {
          const insertRow = async (): Promise<Array<{ id: string }>> => {
            if (table !== schema.messages) return []
            if (row.role === 'assistant' && store.failReplyInserts > 0) {
              store.failReplyInserts--
              throw new Error('insert failed')
            }
            if (row.role === CUT_OFF_ROLE && store.failCutOffInserts > 0) {
              store.failCutOffInserts--
              throw new Error('insert failed')
            }
            const id = row.id ?? randomUUID()
            store.rows.push({ ...row, id, seq: ++store.seq })
            return [{ id }]
          }
          const conflicts = (): boolean =>
            row.clientMessageId != null &&
            store.rows.some(
              (stored) =>
                stored.conversationId === row.conversationId &&
                stored.clientMessageId === row.clientMessageId,
            )
          return {
            then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
              insertRow()
                .then(() => [])
                .then(resolve, reject),
            onConflictDoNothing: () => ({
              returning: async () => (conflicts() ? [] : insertRow()),
            }),
          }
        },
      }),
      select: (projection?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === schema.conversations) {
            return { where: async () => [{ model: 'sonnet' }] }
          }
          let skipCutOffs = false
          let params: unknown[] = []
          const query = {
            innerJoin: () => query,
            where: (condition: unknown) => {
              params = paramsOf(condition)
              skipCutOffs = params.includes(CUT_OFF_ROLE)
              return query
            },
            orderBy: () => query,
            limit: async (n: number) => newestFirst(n, projection, skipCutOffs),
            then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
              store.historyReads.push({ skipCutOffs })
              return Promise.resolve(replayWindow(params, skipCutOffs)).then(resolve, reject)
            },
          }
          return query
        },
      }),
    },
  }
})
// What the retry guard reads of the calendar: its SQL is held by
// tests/integration/chat-retry.pg.test.ts.
vi.mock('@/server/queries/chat-retry', () => ({
  readChangesSince: vi.fn(async (_userId: string, since: Date) => ({
    events: store.calendar
      .filter(({ updatedAt }) => updatedAt >= since)
      .map(({ id, title, startAt, createdAt }) => ({
        id,
        title,
        startAt,
        allDay: false,
        seriesId: null,
        change: createdAt >= since ? 'added' : 'changed',
      })),
    series: [],
  })),
  savedEventSince: vi.fn(
    async (_userId: string, since: Date, wanted: { title: string; startAt: Date }) => {
      const row = store.calendar.find(
        ({ title, startAt, createdAt }) =>
          createdAt >= since &&
          title === wanted.title &&
          startAt.getTime() === wanted.startAt.getTime(),
      )
      return row === undefined ? null : { ...row, endAt: null, allDay: false, seriesId: null }
    },
  ),
  eventUpdatedAt: vi.fn(
    async (_userId: string, id: string) =>
      store.calendar.find((saved) => saved.id === id)?.updatedAt ?? null,
  ),
}))
vi.mock('@/server/queries/cy-goals', () => ({
  getCyEntriesSince: vi.fn(async () => []),
  getCyGoals: vi.fn(),
  getCyMeasure: vi.fn(),
}))
vi.mock('@/server/chat-action-writes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/chat-action-writes')>()),
  readChatTarget: vi.fn(async (_userId: string, id: string) => {
    const row = store.calendar.find((saved) => saved.id === id)
    return row && { ...row, ...{ endAt: null, allDay: false, description: null, color: null } }
  }),
}))
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'unused', opus: 'unused' } }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      const step = model.plan[model.calls++]!
      if (step.throws) throw step.throws
      const parts = step.parts as LanguageModelV4StreamPart[]
      const drop = parts.indexOf('DROP' as never)
      if (drop !== -1) {
        // One part per read: an errored stream drops what it still has queued.
        const sent = parts.slice(0, drop)
        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            pull(controller) {
              const next = sent.shift()
              if (next) controller.enqueue(next)
              else controller.error(new TypeError('terminated'))
            },
          }),
        }
      }
      const cut = parts.indexOf('ABORT' as never)
      if (cut === -1) return { stream: convertArrayToReadableStream(parts) }
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            parts.slice(0, cut).forEach((part) => controller.enqueue(part))
            // A macrotask later, so the parts above have drained through the SDK.
            setTimeout(() => model.deadline.abort(), 10)
          },
        }),
      }
    },
  })
  return {
    MODEL_TIERS: {
      sonnet: { tier: 'sonnet', model: mockModel, multiplier: 1, label: 'Sonnet' },
      opus: { tier: 'opus', model: mockModel, multiplier: 2, label: 'Opus' },
    },
  }
})
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>()
  return { ...actual, streamText: vi.fn(actual.streamText) }
})
vi.mock('next/server', async () => {
  const actual = await vi.importActual<typeof import('next/server')>('next/server')
  return { ...actual, after: vi.fn((task: unknown) => afterTasks.push(task)) }
})
vi.mock('@/auth', () => ({ auth: vi.fn() }))
// The Retry check is the real one, over the in-memory db; spied so a case can
// pin its call or make it throw.
vi.mock('@/server/queries/chat-turns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/queries/chat-turns')>()
  return { ...actual, readResentTurn: vi.fn(actual.readResentTurn) }
})
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
// cybond-specs#48: the one-turn lock is the route's own test's concern; held
// here, and its releases counted.
const lockRelease = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async () => ({ status: 'held', release: lockRelease })),
}))
// The charges storeChargedReply wrote: one per call whose write landed.
const charges = vi.hoisted(() => vi.fn())
// storeChargedReply writes the reply row and its charge as one batch (#871):
// this fake stores the row in the in-memory db, then the charge, so a reply
// insert that fails there rejects the whole write, row and charge together.
vi.mock('@/server/queries/tokens', async () => {
  const { db } = await import('@/db')
  const { messages } = await import('@/db/schema')
  return {
    getTokenBalance: vi.fn().mockResolvedValue(100),
    storeChargedReply: vi.fn(async (userId: string, total: number, reply: ChargedReply) => {
      await db.insert(messages).values({
        conversationId: reply.conversationId,
        role: 'assistant',
        content: reply.content,
      })
      charges(userId, total)
    }),
  }
})
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn().mockResolvedValue('test-context-block'),
}))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn().mockResolvedValue('UTC'),
}))
vi.mock('@/lib/chat/gear-summary', () => ({ getGearSummary: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/chat/system-prompt', () => ({
  buildSystemPrompt: vi.fn(() => 'test-system-prompt'),
}))
// The real tools; spied so a refused turn can show it built none.
vi.mock('@/lib/chat/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat/tools')>()
  return { ...actual, buildChatTools: vi.fn(actual.buildChatTools) }
})
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
// #886: reading a finished reply's text (its parts array; stored rows are
// strings) throws while `failExtract` is set.
vi.mock('@/lib/chat/message-content', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat/message-content')>()
  return {
    ...actual,
    extractText: (content: unknown): string => {
      if (store.failExtract && Array.isArray(content)) throw new TypeError('unreadable reply')
      return actual.extractText(content)
    },
  }
})

import { streamText } from 'ai'
import { auth } from '@/auth'
import { getTokenBalance, storeChargedReply, type ChargedReply } from '@/server/queries/tokens'
import { acquireChatTurnLock } from '@/server/chat-turn-lock'
import { ratelimit } from '@/lib/redis'
import { UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { buildChatTools } from '@/lib/chat/tools'
import { readResentTurn } from '@/server/queries/chat-turns'
import { readChangesSince } from '@/server/queries/chat-retry'
import { getCyEntriesSince, getCyMeasure } from '@/server/queries/cy-goals'
import { POST } from '@/app/api/chat/route'
import { CHAT_TURN_DEADLINE_MS } from '@/lib/chat/reply-pending'

// The SDK turns the route's `timeout` into AbortSignal.timeout(ms); the turn's
// deadline is handed model.deadline's signal instead, which ABORT fires. The
// route passes what is left of the deadline after its setup (#883), a few ms
// short of the whole in a test run, so any value in that last stretch counts.
const SETUP_SLACK_MS = 60_000
const realTimeout = AbortSignal.timeout.bind(AbortSignal)
vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
  ms > CHAT_TURN_DEADLINE_MS - SETUP_SLACK_MS && ms <= CHAT_TURN_DEADLINE_MS
    ? model.deadline.signal
    : realTimeout(ms),
)

const CONVO_ID = '123e4567-e89b-12d3-a456-426614174000'
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}
const ANSWERED_CHARGE = 1200

function textStep(text: string, finish: { unified: string; raw: string }): { parts: unknown[] } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: finish, usage: USAGE },
    ],
  }
}
const ANSWERED = textStep('Here is your plan.', { unified: 'stop', raw: 'end_turn' })
const REFUSED = textStep('I cannot', { unified: 'content-filter', raw: 'refusal' })
// What @ai-sdk/anthropic enqueues for an SSE `error` event: an error part, no finish part.
const FAILED_MID_STREAM = {
  parts: [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'Sure, here is the fir' },
    { type: 'error', error: new Error('overloaded_error') },
  ],
}
// The turn's deadline passes before any output.
const ABORTED = { parts: [{ type: 'stream-start', warnings: [] }, ABORT] }
const FAILED_BEFORE_OUTPUT = { throws: new Error('overloaded_error') }
// A tool-only turn: the model draws a card (step 1 calls the tool, which
// echoes its input), then ends step 2 saying nothing. Each step is charged.
const TOOL_STEP = {
  parts: [
    { type: 'stream-start', warnings: [] },
    {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'showLifeBalance',
      input: JSON.stringify({ categories: [{ label: 'Work', minutes: 60, color: '#000' }] }),
    },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage: USAGE },
  ],
}
function silentStep(finish: { unified: string; raw: string }): { parts: unknown[] } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'finish', finishReason: finish, usage: USAGE },
    ],
  }
}
// A turn whose thinking used the step's whole output cap before any text: no
// reply and no tool call, so a failed turn, stored and charged as none.
const BLANK_AT_CAP = silentStep({ unified: 'length', raw: 'max_tokens' })
const TOOL_ONLY = [TOOL_STEP, silentStep({ unified: 'stop', raw: 'end_turn' })]
const TOOL_ONLY_CHARGE = 2 * ANSWERED_CHARGE
const TOOL_ONLY_REFUSED = [TOOL_STEP, silentStep({ unified: 'content-filter', raw: 'refusal' })]
const TOOL_ONLY_FAILED = [TOOL_STEP, FAILED_BEFORE_OUTPUT]
const REPLY_ANSWERED = { error: 'turn_in_flight', here: true, answered: true }
// #878: the message is already stored; whether it was answered is not read.
const MESSAGE_STORED = { error: 'turn_in_flight', here: true, stored: true }

type Trigger = 'submit-message' | 'regenerate-message'

interface Answer {
  readonly status: number
  readonly body: string
}

function chatRequest(content: string, trigger?: Trigger, id?: string): NextRequest {
  return new NextRequest('http://localhost/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      messages: [{ role: 'user', content, ...(id ? { id } : {}) }],
      conversationId: CONVO_ID,
      ...(trigger ? { trigger } : {}),
    }),
    headers: { 'content-type': 'application/json' },
  })
}

/** Requests started together, as from two tabs, then drained as `send` drains one. */
async function sendAtOnce(requests: readonly NextRequest[]): Promise<Answer[]> {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
  model.deadline = new AbortController()
  afterTasks.length = 0
  const responses = await Promise.all(requests.map((request) => POST(request)))
  const bodies = await Promise.all(responses.map((res) => res.text()))
  await Promise.all(afterTasks)
  return responses.map((res, index) => ({ status: res.status, body: bodies[index]! }))
}

/**
 * One request, its body drained and its after() work awaited, so onEnd or
 * onAbort (and its stores) has run. `id` is the client's own uuid for the
 * turn (#885); a Retry resends the same one.
 */
async function send(content: string, trigger?: Trigger, id?: string): Promise<Answer> {
  return (await sendAtOnce([chatRequest(content, trigger, id)]))[0]!
}

function stored(): Array<{ role: string; content: unknown }> {
  return store.rows.map(({ role, content }) => ({ role, content }))
}

interface SentPart {
  readonly type: string
  readonly text: string
}

/**
 * The turns the model was given on the newest provider call, as role and text:
 * the context block (cybond-specs#52), which opens the newest user turn, is
 * checked and left out, and so is each turn's cache mark.
 */
function lastModelTurns(): unknown {
  const sent = vi.mocked(streamText).mock.calls.at(-1)?.[0].messages as Array<{
    readonly role: string
    readonly content: string | SentPart[]
  }>
  return sent.map(({ role, content }) => {
    if (typeof content === 'string') return { role, content }
    const [context, ...words] = content
    // A Retry's own note follows the context block (`the guard on a Retry`, below).
    expect(context).toEqual({
      type: 'text',
      text: expect.stringMatching(/^test-context-block(?:$|\n\nThis is a second try )/),
    })
    return { role, content: words.map(({ text }) => text).join('\n') }
  })
}

describe('POST /api/chat Retry stores the user turn once (#334, #353)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    store.rows = []
    store.seq = 0
    store.failReplyInserts = 0
    store.failExtract = false
    store.failCutOffInserts = 0
    store.historyReads = []
    model.calls = 0
  })

  it.each([
    ['a refusal', REFUSED],
    ['a provider error mid-stream', FAILED_MID_STREAM],
    ['a provider call failing before any output', FAILED_BEFORE_OUTPUT],
    ['a reply with no text (thinking used the step cap)', BLANK_AT_CAP],
  ])('refuse or error → Retry: after %s, one user row and the answer', async (_, first) => {
    model.plan = [first, ANSWERED]
    await send('Plan my week', 'submit-message')
    await send('Plan my week', 'regenerate-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Plan my week' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
    // Replay joins adjacent same-role rows, so a stored duplicate would reach
    // the model as 'Plan my week\nPlan my week'.
    expect(lastModelTurns()).toEqual([{ role: 'user', content: 'Plan my week' }])
  })

  // #396 review minors (#395): the route hands the check its own user, its
  // conversation, and the turn's text and id; only a Retry runs the check.
  it('a Retry asks the stored-turn check about its own user, conversation, text and id', async () => {
    const id = randomUUID()
    model.plan = [REFUSED, ANSWERED]
    await send('Plan my week', 'submit-message', id)
    expect(readResentTurn).not.toHaveBeenCalled()
    await send('Plan my week', 'regenerate-message', id)
    expect(readResentTurn).toHaveBeenCalledOnce()
    expect(readResentTurn).toHaveBeenCalledWith('u1', CONVO_ID, 'Plan my week', id)
  })

  // Fails closed: a check that cannot be read refuses the turn, which stores,
  // runs and charges nothing, and frees the lock.
  it('a stored-turn check that throws runs no model call, stores no row and charges nothing', async () => {
    vi.mocked(readResentTurn).mockRejectedValueOnce(new Error('db unreachable'))
    model.plan = [ANSWERED]
    await expect(send('Plan my week', 'regenerate-message', randomUUID())).rejects.toThrow(
      'db unreachable',
    )
    expect(streamText).not.toHaveBeenCalled()
    expect(stored()).toEqual([])
    expect(charges).not.toHaveBeenCalled()
    expect(lockRelease).toHaveBeenCalledTimes(1)
  })

  it('a Retry is charged as any answered turn', async () => {
    model.plan = [REFUSED, ANSWERED]
    await send('Plan my week', 'submit-message')
    await send('Plan my week', 'regenerate-message')
    expect(charges).toHaveBeenCalledTimes(1)
    expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
  })

  it('two Retries in a row still leave one user row', async () => {
    model.plan = [REFUSED, REFUSED, ANSWERED]
    await send('Plan my week', 'submit-message')
    await send('Plan my week', 'regenerate-message')
    await send('Plan my week', 'regenerate-message')
    expect(stored().filter((row) => row.role === 'user')).toHaveLength(1)
  })

  // #899, #872: a page reloaded while a Retry runs reads it as pending (the
  // conversation's turn lock held, its newest row the user's), as for a sent
  // turn: the Retry takes the same lock before the model runs, and its stored
  // question stays the newest row until the reply lands.
  it('a Retry holds the turn lock while it runs, its stored question the newest row', async () => {
    model.plan = [REFUSED, ANSWERED]
    await send('Plan my week', 'submit-message')
    const runTurn = vi.mocked(streamText).getMockImplementation()!
    let whileRunning: Array<{ role: string; content: unknown }> = []
    let releasedWhileRunning = 0
    vi.mocked(streamText).mockImplementationOnce((options) => {
      whileRunning = stored()
      releasedWhileRunning = lockRelease.mock.calls.length
      return runTurn(options)
    })
    vi.mocked(acquireChatTurnLock).mockClear()
    lockRelease.mockClear()
    await send('Plan my week', 'regenerate-message')
    expect(acquireChatTurnLock).toHaveBeenCalledTimes(1)
    expect(acquireChatTurnLock).toHaveBeenCalledWith('u1', CONVO_ID)
    expect(vi.mocked(acquireChatTurnLock).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(streamText).mock.invocationCallOrder.at(-1)!,
    )
    expect(releasedWhileRunning).toBe(0)
    expect(whileRunning).toEqual([{ role: 'user', content: 'Plan my week' }])
    expect(lockRelease).toHaveBeenCalledTimes(1)
  })

  it('a new identical message after an assistant reply is stored', async () => {
    model.plan = [ANSWERED, ANSWERED]
    await send('Thanks', 'submit-message')
    await send('Thanks', 'submit-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Thanks' },
      { role: 'assistant', content: 'Here is your plan.' },
      { role: 'user', content: 'Thanks' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
  })

  // cybond-specs#48 review: a Retry offered after the POST reached the route
  // (a proxy's 502 or 504, or a tab on an older bundle after a lost
  // connection) arrives once the reply has landed. Answering it would ask the
  // same question twice and charge twice; a reload of the page shows the reply.
  it('a regenerate after its reply landed is refused: nothing stored, run or charged', async () => {
    model.plan = [ANSWERED, ANSWERED]
    await send('Thanks', 'submit-message')
    vi.clearAllMocks()
    const retried = await send('Thanks', 'regenerate-message')
    expect(retried.status).toBe(409)
    expect(JSON.parse(retried.body)).toEqual(REPLY_ANSWERED)
    expect(stored()).toEqual([
      { role: 'user', content: 'Thanks' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
    expect(model.calls).toBe(1)
    expect(streamText).not.toHaveBeenCalled()
    expect(charges).not.toHaveBeenCalled()
    expect(lockRelease).toHaveBeenCalledOnce()
  })

  // cybond-specs#48 review: a charged turn with no text (the model only drew a
  // card) stores an empty reply row, so its Retry reads as answered too.
  it('a charged tool-only turn stores its user row and an empty reply row', async () => {
    model.plan = [...TOOL_ONLY]
    await send('Show my balance', 'submit-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Show my balance' },
      { role: 'assistant', content: '' },
    ])
    expect(charges).toHaveBeenCalledOnce()
    expect(charges).toHaveBeenCalledWith('u1', TOOL_ONLY_CHARGE)
  })

  it('a regenerate after a tool-only turn is refused: nothing stored, run or charged', async () => {
    model.plan = [...TOOL_ONLY, ANSWERED]
    await send('Show my balance', 'submit-message')
    vi.clearAllMocks()
    const retried = await send('Show my balance', 'regenerate-message')
    expect(retried.status).toBe(409)
    expect(JSON.parse(retried.body)).toEqual(REPLY_ANSWERED)
    expect(stored()).toEqual([
      { role: 'user', content: 'Show my balance' },
      { role: 'assistant', content: '' },
    ])
    expect(model.calls).toBe(TOOL_ONLY.length)
    expect(streamText).not.toHaveBeenCalled()
    expect(charges).not.toHaveBeenCalled()
    expect(lockRelease).toHaveBeenCalledOnce()
  })

  // The empty row reaches the model as no turn at all.
  it('the next question after a tool-only turn replays without an empty turn', async () => {
    model.plan = [...TOOL_ONLY, ANSWERED]
    await send('Show my balance', 'submit-message')
    await send('Thanks', 'submit-message')
    expect(lastModelTurns()).toEqual([{ role: 'user', content: 'Show my balance\nThanks' }])
  })

  // Refused and failed turns are not charged, so they store no empty row: their
  // Retry is answered.
  it.each([
    ['refused', TOOL_ONLY_REFUSED],
    ['failed', TOOL_ONLY_FAILED],
  ])('a %s tool-only turn stores no empty row, and its Retry is answered', async (_, first) => {
    model.plan = [...first, ANSWERED]
    await send('Show my balance', 'submit-message')
    expect(stored()).toEqual([{ role: 'user', content: 'Show my balance' }])
    const retried = await send('Show my balance', 'regenerate-message')
    expect(retried.status).toBe(200)
    expect(stored()).toEqual([
      { role: 'user', content: 'Show my balance' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
    expect(charges).toHaveBeenCalledOnce()
  })

  // The send before it never reached the route (a 503 from the limiter, a
  // fetch that failed): the newest reply answers another question, so this
  // one is still unasked.
  it('a regenerate after a reply to a different question stores and answers it', async () => {
    model.plan = [ANSWERED, ANSWERED]
    await send('Plan my week', 'submit-message')
    await send('Plan my month', 'regenerate-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Plan my week' },
      { role: 'assistant', content: 'Here is your plan.' },
      { role: 'user', content: 'Plan my month' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
    expect(charges).toHaveBeenCalledTimes(2)
  })

  // The rule reads the user row right before the reply, not any older one.
  it('a regenerate repeating an older question, not the one just answered, is answered', async () => {
    model.plan = [ANSWERED, ANSWERED, ANSWERED]
    await send('Thanks', 'submit-message')
    await send('Plan my week', 'submit-message')
    const retried = await send('Thanks', 'regenerate-message')
    expect(retried.status).toBe(200)
    expect(stored().filter((row) => row.role === 'user')).toHaveLength(3)
  })

  it('a Retry of a turn the first request never stored stores it once', async () => {
    model.plan = [ANSWERED]
    await send('Plan my week', 'regenerate-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Plan my week' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
  })

  it('a regenerate whose text differs from the stored trailing turn stores it', async () => {
    model.plan = [REFUSED, ANSWERED]
    await send('Plan my week', 'submit-message')
    await send('Plan my month', 'regenerate-message')
    expect(stored()).toEqual([
      { role: 'user', content: 'Plan my week' },
      { role: 'user', content: 'Plan my month' },
      { role: 'assistant', content: 'Here is your plan.' },
    ])
  })

  it.each([['submit-message' as const], [undefined]])(
    'a typed send (trigger %s) after a refusal stores its turn, even with the same text',
    async (trigger) => {
      model.plan = [REFUSED, ANSWERED]
      await send('Plan my week', 'submit-message')
      await send('Plan my week', trigger)
      expect(stored().filter((row) => row.role === 'user')).toHaveLength(2)
    },
  )

  // #885: each send carries the client's own uuid for its turn, and a Retry
  // resends it, so an identical question sent again after an answer is told
  // apart from a Retry of the answered one.
  describe('a Retry of an identical question that was never stored (#885)', () => {
    const askedAndAnswered = async (): Promise<string> => {
      const firstId = randomUUID()
      await send('yes', 'submit-message', firstId)
      return firstId
    }

    it('a second "yes" refused 429 before it was stored: its Retry runs, stores and answers it', async () => {
      model.plan = [ANSWERED, ANSWERED]
      await askedAndAnswered()
      const secondId = randomUUID()
      vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
      const refused = await send('yes', 'submit-message', secondId)
      expect(refused.status).toBe(429)
      const retried = await send('yes', 'regenerate-message', secondId)
      expect(retried.status).toBe(200)
      expect(stored()).toEqual([
        { role: 'user', content: 'yes' },
        { role: 'assistant', content: 'Here is your plan.' },
        { role: 'user', content: 'yes' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(store.rows[2]!.clientMessageId).toBe(secondId)
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledTimes(2)
    })

    it('a resent identical question whose send never reached the route is answered', async () => {
      model.plan = [ANSWERED, ANSWERED]
      await askedAndAnswered()
      // The second send failed on the way (a proxy, a dropped fetch): no POST.
      const retried = await send('yes', 'regenerate-message', randomUUID())
      expect(retried.status).toBe(200)
      expect(stored().filter((row) => row.role === 'user')).toHaveLength(2)
      expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Here is your plan.' })
      expect(charges).toHaveBeenCalledTimes(2)
    })

    it('a Retry of the answered question itself (its own id) is still refused', async () => {
      model.plan = [ANSWERED, ANSWERED]
      const firstId = await askedAndAnswered()
      vi.clearAllMocks()
      const retried = await send('yes', 'regenerate-message', firstId)
      expect(retried.status).toBe(409)
      expect(JSON.parse(retried.body)).toEqual(REPLY_ANSWERED)
      expect(stored()).toHaveLength(2)
      expect(streamText).not.toHaveBeenCalled()
      expect(charges).not.toHaveBeenCalled()
    })

    // The first "yes" was stored and refused; the second hit a 429. Its Retry
    // is stored under its own id, so a second Retry of it after the reply
    // landed is refused, not run and charged again.
    it('a Retry after an identical, unanswered turn is stored under its id: its second Retry is refused', async () => {
      model.plan = [REFUSED, ANSWERED, ANSWERED]
      await send('yes', 'submit-message', randomUUID())
      const secondId = randomUUID()
      vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
      await send('yes', 'submit-message', secondId)
      expect((await send('yes', 'regenerate-message', secondId)).status).toBe(200)
      const again = await send('yes', 'regenerate-message', secondId)
      expect(again.status).toBe(409)
      expect(stored()).toEqual([
        { role: 'user', content: 'yes' },
        { role: 'user', content: 'yes' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledOnce()
    })

    // #878: under its client message id; the row keeps a server id of its own.
    it('a sent turn is stored under its own id', async () => {
      model.plan = [ANSWERED]
      const firstId = await askedAndAnswered()
      expect(store.rows[0]!.clientMessageId).toBe(firstId)
      expect(store.rows[0]!.id).not.toBe(firstId)
    })
  })

  // #878: a user turn is stored under its client message id, unique per
  // conversation, insert-first: a POST whose id is already stored there is
  // refused before any model call, whatever its trigger, and two POSTs of one
  // message at once store one row and run one turn, by the index alone.
  describe('one message, one turn (#878)', () => {
    it.each([['submit-message' as const], [undefined]])(
      'a resend (trigger %s) after its reply landed is refused: one answer, one charge',
      async (trigger) => {
        model.plan = [ANSWERED, ANSWERED]
        const id = randomUUID()
        expect((await send('Plan my week', 'submit-message', id)).status).toBe(200)
        vi.clearAllMocks()
        const resent = await send('Plan my week', trigger, id)
        expect(resent.status).toBe(409)
        expect(JSON.parse(resent.body)).toEqual(MESSAGE_STORED)
        expect(stored()).toEqual([
          { role: 'user', content: 'Plan my week' },
          { role: 'assistant', content: 'Here is your plan.' },
        ])
        expect(model.calls).toBe(1)
        expect(streamText).not.toHaveBeenCalled()
        expect(charges).not.toHaveBeenCalled()
        expect(lockRelease).toHaveBeenCalledOnce()
      },
    )

    it('resent twice, then retried: the model runs once and the turn is charged once', async () => {
      model.plan = [ANSWERED, ANSWERED]
      const id = randomUUID()
      await send('Plan my week', 'submit-message', id)
      await send('Plan my week', 'submit-message', id)
      await send('Plan my week', 'regenerate-message', id)
      expect(model.calls).toBe(1)
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
    })

    // The per-user lock is held here for both (#870 is out of scope): only
    // the conflict-skipping insert stands between the two and a second turn.
    it('two POSTs of one message at once: one row, one model call, one charge', async () => {
      model.plan = [ANSWERED, ANSWERED]
      const id = randomUUID()
      const answers = await sendAtOnce([
        chatRequest('Plan my week', 'submit-message', id),
        chatRequest('Plan my week', 'submit-message', id),
      ])
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409])
      const refused = answers.find(({ status }) => status === 409)
      expect(JSON.parse(refused!.body)).toEqual(MESSAGE_STORED)
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(model.calls).toBe(1)
      expect(charges).toHaveBeenCalledOnce()
      expect(lockRelease).toHaveBeenCalledTimes(2)
    })

    // A stale tab: its Retry resends a turn a newer one has followed, so the
    // two newest rows don't hold it; its stored id still refuses it.
    it('a Retry of an answered turn a newer turn followed is refused, not stored again', async () => {
      model.plan = [ANSWERED, ANSWERED, ANSWERED]
      const firstId = randomUUID()
      await send('Plan my week', 'submit-message', firstId)
      await send('Thanks', 'submit-message', randomUUID())
      vi.clearAllMocks()
      const retried = await send('Plan my week', 'regenerate-message', firstId)
      expect(retried.status).toBe(409)
      expect(JSON.parse(retried.body)).toEqual(MESSAGE_STORED)
      expect(stored()).toHaveLength(4)
      expect(streamText).not.toHaveBeenCalled()
      expect(charges).not.toHaveBeenCalled()
    })

    it('a resend of an unanswered turn by submit is refused too; only a Retry runs it', async () => {
      model.plan = [REFUSED, ANSWERED]
      const id = randomUUID()
      await send('Plan my week', 'submit-message', id)
      const resent = await send('Plan my week', 'submit-message', id)
      expect(resent.status).toBe(409)
      // Not "already answered": the stored turn has no reply yet.
      expect(JSON.parse(resent.body)).toEqual(MESSAGE_STORED)
      expect(model.calls).toBe(1)
      const retried = await send('Plan my week', 'regenerate-message', id)
      expect(retried.status).toBe(200)
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(charges).toHaveBeenCalledOnce()
    })
  })

  // #886: a charged turn whose reply row could not be stored as text still
  // leaves a row marking it answered, so its Retry is refused, not charged twice.
  // #871: the text is written twice before the empty row stands in for it.
  describe('a charged turn whose reply could not be stored (#886)', () => {
    const retryAfter = async (fail: () => void): Promise<Answer> => {
      model.plan = [ANSWERED, ANSWERED]
      const id = randomUUID()
      fail()
      await send('Plan my week', 'submit-message', id)
      store.failExtract = false
      return send('Plan my week', 'regenerate-message', id)
    }

    it.each([
      ['its text could not be read', (): void => void (store.failExtract = true)],
      ['its row failed to store twice', (): void => void (store.failReplyInserts = 2)],
    ])(
      '%s: an empty reply row marks it answered; the Retry is refused, charged once',
      async (_, fail) => {
        const retried = await retryAfter(fail)
        expect(stored()).toEqual([
          { role: 'user', content: 'Plan my week' },
          { role: 'assistant', content: '' },
        ])
        expect(retried.status).toBe(409)
        expect(JSON.parse(retried.body)).toEqual(REPLY_ANSWERED)
        expect(model.calls).toBe(1)
        expect(charges).toHaveBeenCalledOnce()
        expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
      },
    )

    it('its row failed to store once: the text lands on the second write, charged once', async () => {
      const retried = await retryAfter(() => void (store.failReplyInserts = 1))
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(retried.status).toBe(409)
      expect(JSON.parse(retried.body)).toEqual(REPLY_ANSWERED)
      expect(model.calls).toBe(1)
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
    })

    it('no reply row at all could be stored: the turn is not charged, its Retry is, once', async () => {
      const retried = await retryAfter(() => void (store.failReplyInserts = 3))
      expect(retried.status).toBe(200)
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
    })
  })

  // #894 ruling: a turn its deadline cuts short is not charged. It stores a
  // cut-off marker row, which a reload shows as "Cy was cut off" under the
  // question; its Retry runs the turn again and is charged normally, once.
  describe('a Retry after a turn its deadline cut short (#894)', () => {
    const CUT_TEXT = 'Sure, here is the first part of your plan'
    const DEADLINE_CUT = {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: CUT_TEXT },
        ABORT,
      ],
    }
    const DEADLINE_CUT_EMPTY = { parts: [{ type: 'stream-start', warnings: [] }, ABORT] }
    const MARKER = { role: 'cut_off', content: '' }

    it.each([
      ['after part of a reply', DEADLINE_CUT],
      ['before any output', DEADLINE_CUT_EMPTY],
    ])('a turn cut %s stores its marker and is not charged', async (_name, cut) => {
      model.plan = [cut]
      await send('Plan my week', 'submit-message', randomUUID())
      expect(stored()).toEqual([{ role: 'user', content: 'Plan my week' }, MARKER])
      expect(charges).not.toHaveBeenCalled()
    })

    it('its Retry runs the turn and is charged once; a second Retry is refused', async () => {
      model.plan = [DEADLINE_CUT, ANSWERED]
      const id = randomUUID()
      await send('Plan my week', 'submit-message', id)
      const retried = await send('Plan my week', 'regenerate-message', id)
      expect(retried.status).toBe(200)
      expect(retried.body).toContain('Here is your plan.')
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        MARKER,
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)

      // A second Retry, or the same Retry from another tab: already answered.
      const again = await send('Plan my week', 'regenerate-message', id)
      expect(again.status).toBe(409)
      expect(JSON.parse(again.body)).toEqual(REPLY_ANSWERED)
      expect(stored()).toHaveLength(3)
      expect(model.calls).toBe(2)
      expect(charges).toHaveBeenCalledOnce()
    })

    it('the marker is never sent to the model', async () => {
      model.plan = [DEADLINE_CUT, ANSWERED]
      const id = randomUUID()
      await send('Plan my week', 'submit-message', id)
      await send('Plan my week', 'regenerate-message', id)
      expect(lastModelTurns()).toEqual([{ role: 'user', content: 'Plan my week' }])
      // The history read leaves markers out in its SQL, so none takes a slot.
      expect(store.historyReads.at(-1)).toEqual({ skipCutOffs: true })
    })

    it('a turn cut twice keeps both markers; its next Retry is still answered, charged once', async () => {
      model.plan = [DEADLINE_CUT, DEADLINE_CUT_EMPTY, ANSWERED]
      const id = randomUUID()
      await send('Plan my week', 'submit-message', id)
      await send('Plan my week', 'regenerate-message', id)
      expect(charges).not.toHaveBeenCalled()
      const retried = await send('Plan my week', 'regenerate-message', id)
      expect(retried.status).toBe(200)
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        MARKER,
        MARKER,
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
    })

    it('a cut turn whose marker fails to store is still not charged; its Retry is, once', async () => {
      model.plan = [DEADLINE_CUT, ANSWERED]
      const id = randomUUID()
      store.failCutOffInserts = 1
      await send('Plan my week', 'submit-message', id)
      expect(stored()).toEqual([{ role: 'user', content: 'Plan my week' }])
      expect(charges).not.toHaveBeenCalled()
      const retried = await send('Plan my week', 'regenerate-message', id)
      expect(retried.status).toBe(200)
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
    })

    // A new question after a cut: the marker stays in the table but takes no
    // history slot, and the model gets both questions.
    it('a new question after a cut sends the model the earlier question, not the marker', async () => {
      model.plan = [DEADLINE_CUT, ANSWERED]
      await send('Plan my week', 'submit-message', randomUUID())
      await send('Just Monday then', 'submit-message', randomUUID())
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        MARKER,
        { role: 'user', content: 'Just Monday then' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(lastModelTurns()).toEqual([
        { role: 'user', content: 'Plan my week\nJust Monday then' },
      ])
    })
  })

  // #360: once the response has ended, a serverless function may be frozen,
  // and only the work after() holds keeps it running. A finished turn's
  // settle (its reply row, its charge, the expiry bump and the lock release)
  // must be in that work until it lands, whoever ends the stream first: a
  // client that leaves, or the turn's deadline passing while the settle writes.
  describe('a finished turn whose settle is still writing (#360)', () => {
    const HELD_FOR_MS = 20
    // Holds the reply's charged write open until `release` is called;
    // `started` resolves once the settle has reached that write.
    const holdChargedWrite = (): { started: Promise<void>; release: () => void } => {
      const write = vi.mocked(storeChargedReply).getMockImplementation()!
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      vi.mocked(storeChargedReply).mockImplementationOnce(async (...args) => {
        markStarted()
        await gate
        return write(...args)
      })
      return { started, release }
    }
    // True when some work handed to after() has not ended within HELD_FOR_MS.
    const afterStillHolds = async (): Promise<boolean> => {
      const timedOut = Symbol('timed out')
      const ended = await Promise.race([
        Promise.allSettled(afterTasks),
        new Promise((resolve) => setTimeout(() => resolve(timedOut), HELD_FOR_MS)),
      ])
      return ended === timedOut
    }
    // A request whose client leaves at once, without reading the reply.
    const sendAndLeave = async (): Promise<void> => {
      vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
      model.deadline = new AbortController()
      afterTasks.length = 0
      const response = await POST(chatRequest('Plan my week', 'submit-message', randomUUID()))
      await response.body!.cancel()
    }
    const expectStoredAndChargedOnce = (): void => {
      expect(stored()).toEqual([
        { role: 'user', content: 'Plan my week' },
        { role: 'assistant', content: 'Here is your plan.' },
      ])
      expect(charges).toHaveBeenCalledOnce()
      expect(charges).toHaveBeenCalledWith('u1', ANSWERED_CHARGE)
      expect(lockRelease).toHaveBeenCalledOnce()
    }

    it('a client that leaves: after() holds the turn until its reply is stored and charged', async () => {
      model.plan = [ANSWERED]
      const write = holdChargedWrite()
      await sendAndLeave()
      await write.started
      expect(await afterStillHolds()).toBe(true)
      expect(charges).not.toHaveBeenCalled()
      write.release()
      await Promise.all(afterTasks)
      expectStoredAndChargedOnce()
    })

    // The deadline passes while onEnd writes the charge. The turn has settled,
    // so whatever the SDK does with the abort (ai 7.1.17 waits for onEnd and
    // runs no onAbort), nothing marks it cut or ends it a second time, and the
    // write stays held by after().
    it('a deadline that passes mid-settle: after() holds it; charged once, no cut-off marker', async () => {
      model.plan = [ANSWERED]
      const write = holdChargedWrite()
      await sendAndLeave()
      await write.started
      model.deadline.abort()
      expect(await afterStillHolds()).toBe(true)
      expect(charges).not.toHaveBeenCalled()
      write.release()
      await Promise.all(afterTasks)
      expectStoredAndChargedOnce()
    })
  })
})

// docs/agents/chat.md: a Retry of a cut-off reply finishes what is missing and
// never repeats a write its first try already made.
describe('POST /api/chat the guard on a Retry of a cut-off reply', () => {
  const QUESTION = 'Add a swim and lunch tomorrow'
  const SWIM = { title: 'Swim', date: '2026-06-09', start: '07:00', end: '08:00' }
  const LUNCH = { title: 'Lunch', date: '2026-06-09', start: '12:00', end: '13:00' }
  const RUN_AT_PARK = {
    entityType: 'event',
    entityId: 'e1',
    operation: 'update',
    expectedTitle: 'Run',
    expectedStart: '2026-06-10 07:00',
    changes: { location: 'Park' },
  }
  const SWIM_CONFIRMED = '[CONFIRMED] Swim — 2026-06-09 07:00–08:00'
  const LUNCH_DENIED = '[DENY] Lunch — 2026-06-09 12:00–13:00 reason: make it 1pm'
  const NOTE = 'This is a second try at the newest message'

  type Call = readonly [toolName: string, input: object]

  function calls(...tools: readonly Call[]): unknown[] {
    return [
      { type: 'stream-start', warnings: [] },
      ...tools.map(([toolName, input], index) => ({
        type: 'tool-call',
        toolCallId: `call-${index}`,
        toolName,
        input: JSON.stringify(input),
      })),
    ]
  }
  /** A step that calls the tools and finishes. */
  const step = (...tools: readonly Call[]): { parts: unknown[] } => ({
    parts: [
      ...calls(...tools),
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage: USAGE },
    ],
  })
  /** A step that draws its cards, then is cut by the turn's deadline. */
  const cutAfter = (...tools: readonly Call[]): { parts: unknown[] } => ({
    parts: [...calls(...tools), ABORT],
  })

  const now = (): Date => store.dateOf(++store.seq)

  /** Confirming a card: the event is saved now. */
  function save({ title, date, start }: typeof SWIM): void {
    const at = now()
    const startAt = new Date(`${date}T${start}:00Z`)
    store.calendar.push({
      id: randomUUID(),
      title,
      startAt,
      location: null,
      createdAt: at,
      updatedAt: at,
    })
  }

  /** What the page gets of each finished tool call, in order. */
  function outputs({ body }: Answer): unknown[] {
    return body
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { type: string; output?: unknown })
      .filter(({ type }) => type === 'tool-output-available')
      .map(({ output }) => output)
  }

  /** The context part of the newest provider call: the block, and any Retry note. */
  function sentContext(): string {
    const sent = vi.mocked(streamText).mock.calls.at(-1)![0].messages as Array<{
      readonly content: SentPart[]
    }>
    return sent.at(-1)!.content[0]!.text
  }

  const DONE = { error: expect.stringContaining('Already'), alreadyDone: true }

  beforeEach(() => {
    store.rows = []
    store.seq = 0
    store.calendar = []
    model.calls = 0
    vi.mocked(getCyEntriesSince).mockResolvedValue([])
    vi.mocked(streamText).mockClear()
    charges.mockClear()
    lockRelease.mockClear()
  })

  it('cut after a create: the event is there, so its Retry draws no second card', async () => {
    const id = randomUUID()
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(['proposeEvent', SWIM]), ANSWERED]
    await send(QUESTION, 'submit-message', id)
    save(SWIM)

    const retried = await send(QUESTION, 'regenerate-message', id)

    expect(outputs(retried)).toEqual([DONE])
    expect(sentContext()).toContain(NOTE)
    expect(sentContext()).toContain('[e1] Swim · 2026-06-09 07:00 — added')
    // The model gets its next step, and says what is done.
    expect(retried.body).toContain('Here is your plan.')
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Here is your plan.' })
    expect(charges).toHaveBeenCalledOnce()
  })

  // The first step draws the card and goes on (its sibling was refused); the
  // connection to the model is lost in the next one. The card is confirmed.
  it('the model connection lost after a card: its Retry draws no second card, charged once', async () => {
    const id = randomUUID()
    model.plan = [
      step(['proposeEvent', SWIM], ['proposeEvent', { ...LUNCH, end: LUNCH.start }]),
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'The swim is' },
          DROP,
        ],
      },
      step(['proposeEvent', SWIM]),
      ANSWERED,
    ]
    const first = await send(QUESTION, 'submit-message', id)
    expect(outputs(first)[0]).toMatchObject({ title: 'Swim' })
    expect(model.calls).toBe(2)
    expect(stored()).toEqual([
      { role: 'user', content: QUESTION },
      { role: 'cut_off', content: '' },
    ])
    expect(charges).not.toHaveBeenCalled()
    expect(lockRelease).toHaveBeenCalledOnce()
    save(SWIM)

    const retried = await send(QUESTION, 'regenerate-message', id)

    expect(outputs(retried)).toEqual([DONE])
    expect(sentContext()).toContain(NOTE)
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Here is your plan.' })
    expect(charges).toHaveBeenCalledOnce()
  })

  it('cut after an update: the change is there, so its Retry draws no second card', async () => {
    const id = randomUUID()
    save({ title: 'Run', date: '2026-06-10', start: '07:00', end: '08:00' })
    model.plan = [ABORTED, step(['proposeAction', RUN_AT_PARK]), ANSWERED]
    await send('Run at the park', 'submit-message', id)
    store.calendar = store.calendar.map((row) => ({ ...row, location: 'Park', updatedAt: now() }))

    const retried = await send('Run at the park', 'regenerate-message', id)

    expect(sentContext()).toContain('[e1] Run · 2026-06-10 07:00 — changed')
    expect(outputs(retried)).toEqual([{ error: expect.any(String), alreadyDone: true }])
  })

  it('cut between two writes: its Retry proposes only the missing one', async () => {
    const id = randomUUID()
    const both = [
      ['proposeEvent', SWIM],
      ['proposeEvent', LUNCH],
    ] as const
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(...both), ANSWERED]
    await send(QUESTION, 'submit-message', id)
    save(SWIM)

    const retried = await send(QUESTION, 'regenerate-message', id)

    expect(outputs(retried)).toEqual([DONE, LUNCH])
  })

  it('a step with a card and a saved answer goes on, and stores the card line after the words', async () => {
    const id = randomUUID()
    const both = [
      ['proposeEvent', SWIM],
      ['proposeEvent', LUNCH],
    ] as const
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(...both), ANSWERED]
    await send(QUESTION, 'submit-message', id)
    save(SWIM)

    await send(QUESTION, 'regenerate-message', id)

    // The cut try, the Retry's step with the card, and one to say what it left out.
    expect(model.calls).toBe(3)
    const proposed = 'Here is your plan.\nProposed: Lunch — 2026-06-09 12:00–13:00'
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: proposed })
    // A typed answer to the open card reaches the model with the card's times.
    await send('make it 10', 'submit-message', randomUUID())
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: QUESTION },
      { role: 'assistant', content: proposed },
      { role: 'user', content: 'make it 10' },
    ])
  })

  it('a follow-up refused before it was stored: its Retry past the cut question is guarded', async () => {
    const id = randomUUID()
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(['proposeEvent', SWIM]), ANSWERED]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect((await send('continue', 'submit-message', id)).status).toBe(429)

    expect(outputs(await send('continue', 'regenerate-message', id))).toEqual([DONE])
    expect(sentContext()).toContain(NOTE)
  })

  it('a follow-up refused before it was stored, after an answered question, is no such Retry', async () => {
    const id = randomUUID()
    model.plan = [ANSWERED, step(['proposeEvent', SWIM])]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect((await send('another swim', 'submit-message', id)).status).toBe(429)

    expect(outputs(await send('another swim', 'regenerate-message', id))).toEqual([SWIM])
    expect(sentContext()).toBe('test-context-block')
  })

  it('cut again after its card: nothing is charged, and the next Retry draws the card again', async () => {
    const id = randomUUID()
    const both = [
      ['proposeEvent', SWIM],
      ['proposeEvent', LUNCH],
    ] as const
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(...both), ABORTED, step(...both), ANSWERED]
    await send(QUESTION, 'submit-message', id)
    save(SWIM)

    expect(outputs(await send(QUESTION, 'regenerate-message', id))).toEqual([DONE, LUNCH])
    expect(charges).not.toHaveBeenCalled()

    expect(outputs(await send(QUESTION, 'regenerate-message', id))).toEqual([DONE, LUNCH])
    expect(charges).toHaveBeenCalledOnce()
  })

  it('a Retry that asks for a different write draws its card', async () => {
    const id = randomUUID()
    const later = { ...SWIM, start: '09:00', end: '10:00' }
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(['proposeEvent', later])]
    await send(QUESTION, 'submit-message', id)
    save(SWIM)

    expect(outputs(await send(QUESTION, 'regenerate-message', id))).toEqual([later])
  })

  it('an event there before the question is no repeat of it', async () => {
    const id = randomUUID()
    save(SWIM)
    model.plan = [ABORTED, step(['proposeEvent', SWIM])]
    await send(QUESTION, 'submit-message', id)

    expect(outputs(await send(QUESTION, 'regenerate-message', id))).toEqual([SWIM])
    expect(sentContext()).toContain('since this question: none.')
  })

  it('a card confirmed after the cut: its line runs as the Retry and repeats nothing', async () => {
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(['proposeEvent', SWIM]), ANSWERED]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)

    const confirmed = await send(SWIM_CONFIRMED, 'submit-message', randomUUID())

    expect(outputs(confirmed)).toEqual([DONE])
    expect(sentContext()).toContain(NOTE)
  })

  it('that line cut too: its own Retry still looks back to the typed question', async () => {
    const id = randomUUID()
    model.plan = [ABORTED, ABORTED, step(['proposeEvent', SWIM]), ANSWERED]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)
    await send(SWIM_CONFIRMED, 'submit-message', id)

    expect(outputs(await send(SWIM_CONFIRMED, 'regenerate-message', id))).toEqual([DONE])
  })

  it('a reasoned denial past the cut question: its line runs as the Retry too', async () => {
    const both = [
      ['proposeEvent', SWIM],
      ['proposeEvent', { ...LUNCH, start: '13:00', end: '14:00' }],
    ] as const
    model.plan = [cutAfter(['proposeEvent', SWIM], ['proposeEvent', LUNCH]), step(...both)]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)

    const denied = await send(LUNCH_DENIED, 'submit-message', randomUUID())

    expect(outputs(denied)).toEqual([DONE, both[1][1]])
    expect(sentContext()).toContain(NOTE)
  })

  it('a reasoned denial of an answered question is no Retry', async () => {
    const later = { ...LUNCH, start: '13:00', end: '14:00' }
    model.plan = [step(['proposeEvent', LUNCH]), step(['proposeEvent', later])]
    await send(QUESTION, 'submit-message', randomUUID())

    const denied = await send(LUNCH_DENIED, 'submit-message', randomUUID())

    expect(outputs(denied)).toEqual([later])
    expect(sentContext()).toBe('test-context-block')
  })

  it('typed again and cut again: its Retry looks back to the first question', async () => {
    const id = randomUUID()
    model.plan = [
      cutAfter(['proposeEvent', SWIM]),
      ABORTED,
      step(['proposeEvent', SWIM], ['proposeEvent', LUNCH]),
    ]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)
    await send('please try again', 'submit-message', id)

    const retried = await send('please try again', 'regenerate-message', id)

    expect(outputs(retried)).toEqual([DONE, LUNCH])
    expect(sentContext()).toContain('Swim · 2026-06-09 07:00 — added')
  })

  it('cut after a delete: the row and its ref are gone, so its Retry is no error', async () => {
    const id = randomUUID()
    const remove = { ...RUN_AT_PARK, operation: 'delete', changes: undefined }
    const removeMany = { delete: [{ ref: 'e1', title: 'Run' }] }
    save({ title: 'Run', date: '2026-06-10', start: '07:00', end: '08:00' })
    model.plan = [
      ABORTED,
      step(['proposeAction', remove], ['proposeChanges', removeMany]),
      ANSWERED,
    ]
    await send('Remove the run', 'submit-message', id)
    store.calendar = []

    const retried = await send('Remove the run', 'regenerate-message', id)

    const gone = {
      error: expect.stringMatching(/not on the calendar.*may already be deleted/),
      alreadyDone: true,
    }
    expect(outputs(retried)).toEqual([gone, gone])
    expect(retried.body).toContain('Here is your plan.')
  })

  it('cut after a move: named by its old start, the event is already there', async () => {
    const id = randomUUID()
    const startAt = new Date('2026-06-10T08:00:00Z')
    const move = { ...RUN_AT_PARK, changes: { startAt: startAt.toISOString() } }
    save({ title: 'Run', date: '2026-06-10', start: '07:00', end: '08:00' })
    model.plan = [ABORTED, step(['proposeAction', move]), ANSWERED]
    await send('Run at 8', 'submit-message', id)
    store.calendar = store.calendar.map((row) => ({ ...row, startAt, updatedAt: now() }))

    expect(outputs(await send('Run at 8', 'regenerate-message', id))).toEqual([
      { error: expect.stringContaining('already has every change'), alreadyDone: true },
    ])
  })

  describe('two equal entries asked for, one logged before the cut', () => {
    const TWICE = 'Log 2 at lunch and 2 at dinner, and book lunch'
    const today = new Date().toISOString().slice(0, 'YYYY-MM-DD'.length)
    const measureId = randomUUID()
    const entry = { measureId, value: 2, date: today }
    const water = { id: measureId, name: 'Water', dimension: 'count', freeUnit: null } as const
    const logged = { measureId, measureName: 'Water', value: 2, localDate: today, amount: '2' }
    const CARD = expect.objectContaining({ measureName: 'Water' })

    beforeEach(() => {
      vi.mocked(getCyMeasure).mockResolvedValue(water as never)
      vi.mocked(getCyEntriesSince).mockResolvedValue([logged])
    })

    it('its Retry draws the other', async () => {
      const id = randomUUID()
      model.plan = [
        ABORTED,
        step(['proposeMeasureEntry', entry], ['proposeMeasureEntry', entry]),
        ANSWERED,
      ]
      await send(TWICE, 'submit-message', id)

      expect(outputs(await send(TWICE, 'regenerate-message', id))).toEqual([DONE, CARD])
    })

    it('proposed once beside a card, the turn goes on and the other is drawn next', async () => {
      const id = randomUUID()
      model.plan = [
        ABORTED,
        step(['proposeMeasureEntry', entry], ['proposeEvent', LUNCH]),
        step(['proposeMeasureEntry', entry]),
      ]
      await send(TWICE, 'submit-message', id)

      const retried = await send(TWICE, 'regenerate-message', id)

      expect(outputs(retried)).toEqual([DONE, expect.objectContaining({ title: 'Lunch' }), CARD])
      expect(model.calls).toBe(3)
      expect(stored().at(-1)?.content).toMatch(
        /^Proposed: Lunch — 2026-06-09 12:00–13:00\nProposed: Log 2 .*Water/,
      )
    })
  })

  it('a killed process left only the stored question: its Retry repeats nothing', async () => {
    const id = randomUUID()
    store.rows.push({
      id: randomUUID(),
      clientMessageId: id,
      conversationId: CONVO_ID,
      role: 'user',
      content: QUESTION,
      seq: ++store.seq,
    })
    save(SWIM)
    model.plan = [step(['proposeEvent', SWIM]), ANSWERED]

    expect(outputs(await send(QUESTION, 'regenerate-message', id))).toEqual([DONE])
    expect(sentContext()).toContain(NOTE)
  })

  // The gates ahead of the turn hold for a Retry as for a new message.
  it.each([
    {
      gate: 'over the rate limit',
      refuse: () => vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never),
      refused: { status: 429, error: 'Rate limited' },
    },
    {
      gate: 'with the rate limiter down',
      refuse: () => vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('upstash down')),
      refused: { status: 503, error: UNAVAILABLE_MESSAGE },
    },
    {
      gate: 'with too few credits',
      refuse: () => vi.mocked(getTokenBalance).mockResolvedValueOnce(0),
      refused: { status: 402, error: 'insufficient_tokens' },
    },
  ])(
    'a Retry $gate is refused as a new message is: no model, no tools, no write',
    async ({ refuse, refused }) => {
      const id = randomUUID()
      model.plan = [ABORTED, ANSWERED]
      await send(QUESTION, 'submit-message', id)
      const before = stored()
      vi.mocked(streamText).mockClear()
      vi.mocked(buildChatTools).mockClear()

      const attempts: ReadonlyArray<readonly [Trigger, string]> = [
        ['regenerate-message', id],
        // A Retry of a question the first request never stored.
        ['regenerate-message', randomUUID()],
        ['submit-message', randomUUID()],
      ]
      for (const [trigger, messageId] of attempts) {
        refuse()
        const { status, body } = await send(QUESTION, trigger, messageId)
        expect(status).toBe(refused.status)
        expect(JSON.parse(body)).toEqual({ error: refused.error })
      }

      expect(streamText).not.toHaveBeenCalled()
      expect(buildChatTools).not.toHaveBeenCalled()
      expect(stored()).toEqual(before)
      expect(charges).not.toHaveBeenCalled()
      // The refusal leaves the question open: its next Retry runs.
      expect((await send(QUESTION, 'regenerate-message', id)).body).toContain('Here is your plan.')
      expect(buildChatTools).toHaveBeenCalledOnce()
    },
  )

  it('a new message with the same words is no Retry: it draws the card again', async () => {
    model.plan = [cutAfter(['proposeEvent', SWIM]), step(['proposeEvent', SWIM])]
    await send(QUESTION, 'submit-message', randomUUID())
    save(SWIM)

    const fresh = await send(QUESTION, 'submit-message', randomUUID())

    expect(outputs(fresh)).toEqual([SWIM])
    expect(sentContext()).toBe('test-context-block')
  })

  it('the changes cannot be read: no model call, no charge, and the turn is freed', async () => {
    const id = randomUUID()
    model.plan = [ABORTED]
    await send(QUESTION, 'submit-message', id)
    lockRelease.mockClear()
    vi.mocked(readChangesSince).mockRejectedValueOnce(new Error('db down'))

    await expect(send(QUESTION, 'regenerate-message', id)).rejects.toThrow('db down')

    expect(model.calls).toBe(1)
    expect(charges).not.toHaveBeenCalled()
    expect(lockRelease).toHaveBeenCalledOnce()
  })
})
