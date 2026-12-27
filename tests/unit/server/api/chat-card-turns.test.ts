// cybond-specs#52: fewer model calls per card. A step that draws a proposal
// card ends the turn, and a card line that only records what the card already
// did ([CONFIRMED] ..., a [DENY] naming the proposal with no reason, or the
// bare [DENY] of older rows) is stored with no model call, for the next turn's
// history to carry. The route against the REAL AI SDK streamText
// and an offline mock model, over an in-memory messages table, so each case
// counts the model calls, rows and charges a run of requests leaves behind.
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

const { store, model, afterTasks } = vi.hoisted(() => ({
  // Rows in insert order; seq stands in for created_at.
  store: { rows: [] as StoredRow[], seq: 0 },
  // One entry per provider call: the parts it streams.
  model: { plan: [] as Array<{ parts: unknown[] }>, calls: 0 },
  // Work handed to after(), so a request is drained only once it has settled.
  afterTasks: [] as unknown[],
}))

// An in-memory db, as in chat-retry.test.ts: the conversation guard always
// finds the caller's live conversation; a limited messages read returns the
// newest rows first; the history read returns, oldest first, every row from
// its window's start on (cybond-specs#52): the newest user row that is not a
// card line at or before the block cut, the window size, block and card
// prefixes being its SQL's params;
// an insert that skips a conflict stores nothing when a row of its
// conversation already holds its client message id.
vi.mock('@/db', async () => {
  const schema = await import('@/db/schema')
  const { randomUUID } = await import('node:crypto')
  const { PgDialect } = await import('drizzle-orm/pg-core')
  const paramsOf = (condition: unknown): unknown[] =>
    new PgDialect().sqlToQuery(condition as never).params
  const hasText = (row: StoredRow): boolean => row.content !== ''
  const replayWindow = (params: unknown[]): unknown[] => {
    const rows = [...store.rows].sort((a, b) => a.seq - b.seq)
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
    return rows.filter((row) => row.seq >= start).map((row) => ({ ...row, seq: undefined }))
  }
  const newestFirst = (n: number, projection: Record<string, unknown> | undefined): unknown[] =>
    [...store.rows]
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
          let params: unknown[] = []
          const query = {
            innerJoin: () => query,
            where: (condition: unknown) => {
              params = paramsOf(condition)
              return query
            },
            orderBy: () => query,
            limit: async (n: number) => newestFirst(n, projection),
            then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve(replayWindow(params)).then(resolve, reject),
          }
          return query
        },
      }),
    },
  }
})
vi.mock('@/lib/ai', () => ({ tierModels: { sonnet: 'unused', opus: 'unused' } }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      const step = model.plan[model.calls++]
      if (step === undefined) throw new Error('no model call planned')
      return { stream: convertArrayToReadableStream(step.parts as LanguageModelV4StreamPart[]) }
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
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn().mockResolvedValue({ success: true }) },
}))
const lockRelease = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async () => ({ status: 'held', release: lockRelease })),
  getChatTurnInFlight: vi.fn(async () => null),
}))
// The charges storeChargedReply wrote: one per call whose write landed.
const charges = vi.hoisted(() => vi.fn())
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
// The block shows the standup, so the turn's ref table names it e1 (cybond-specs#52).
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn(async (_zone: string, refs: TurnRefs) => {
    refs.events.refFor('6c1f9d2a-8b3e-4f5a-9d7c-1e2b3c4d5e6f')
    return 'test-context-block'
  }),
}))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn().mockResolvedValue('UTC'),
}))
vi.mock('@/lib/chat/gear-summary', () => ({ getGearSummary: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/chat/system-prompt', () => ({
  buildSystemPrompt: vi.fn(() => 'test-system-prompt'),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
// proposeAction reads the event it names (cybond-specs#52): the caller's standup.
vi.mock('@/server/chat-action-writes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/chat-action-writes')>()),
  readChatTarget: vi.fn(async () => ({
    title: 'Standup',
    startAt: new Date('2027-01-05T09:00:00Z'),
    endAt: new Date('2027-01-05T09:15:00Z'),
    allDay: false,
    location: null,
    description: null,
    color: null,
    status: 'pending',
    fixed: false,
    details: null,
  })),
}))
// cybond-specs#60: Cy's delete of that standup writes, as the real one would, with no database.
vi.mock('@/server/chat-event-writes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/chat-event-writes')>()),
  deleteChatEvent: vi.fn(async () => ({ data: { success: true } })),
}))

import { streamText } from 'ai'
import { auth } from '@/auth'
import type { ChargedReply } from '@/server/queries/tokens'
import type { TurnRefs } from '@/lib/chat/turn-refs'
import { getTokenBalance } from '@/server/queries/tokens'
import { acquireChatTurnLock } from '@/server/chat-turn-lock'
import { bumpConversationExpiryForUser } from '@/server/queries/conversation-expiry'
import { getCyGoals, getCyMeasure } from '@/server/queries/cy-goals'
import { deleteChatEvent } from '@/server/chat-event-writes'
import { logger } from '@/lib/logger'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { ratelimit } from '@/lib/redis'
import {
  actionCardSummary,
  confirmedLine,
  confirmedLines,
  type ActionCardFields,
} from '@/lib/chat/card-signal'
import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import { getMode } from '@/lib/chat/modes'
import { POST } from '@/app/api/chat/route'

const CONVO_ID = '123e4567-e89b-12d3-a456-426614174000'
// A delete of the standup above, named the way proposeAction requires: by its
// ref in the context block. The card's words come from the stored row
// (cybond-specs#52), never from the model.
const DELETE_STANDUP = {
  entityId: 'e1',
  operation: 'delete',
  expectedTitle: 'Standup',
  expectedStart: '2027-01-05 09:00',
}
const LONG_UPDATE_STANDUP = {
  ...DELETE_STANDUP,
  operation: 'update',
  changes: { description: 'Agenda\n'.repeat(200) },
}
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}
const STEP_CHARGE = 1200
const TOOL_CALLS = { unified: 'tool-calls', raw: 'tool_use' }
const END_TURN = { unified: 'stop', raw: 'end_turn' }

const STANDUP = { title: 'Standup', date: '2027-01-05', start: '09:00', end: '10:00' }
const LUNCH = { title: 'Lunch', date: '2027-01-05', start: '12:00', end: '13:00' }
const CONFIRMED_STANDUP = '[CONFIRMED] Standup — 2027-01-05 09:00–10:00'
const CONFIRMED_RUN = '[CONFIRMED] Logged 5 km for Running on 2027-01-05'
const MEASURE_ID = '7d1c2b4e-1111-4222-8333-444455556666'
const DENY_STANDUP = '[DENY] Standup — 2027-01-05 09:00–10:00'
const DENY_LUNCH = '[DENY] Lunch — 2027-01-05 12:00–13:00'
/** The reply a turn that stopped at the standup card with no text stores. */
const PROPOSED_STANDUP = 'Proposed: Standup — 2027-01-05 09:00–10:00'
const PROPOSED_DELETE = 'Proposed: Delete Standup · 2027-01-05 · 09:00–09:15'
const PROPOSED_LUNCH = 'Proposed: Lunch — 2027-01-05 12:00–13:00'
/** `YYYY-MM-DD` at the head of an ISO instant. */
const DATE_KEY_LENGTH = 10
/** Far longer than any line a card builds. */
const OVER_LONG = 2_000

interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
}

function toolStep(calls: readonly ToolCall[], text?: string): { parts: unknown[] } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      ...(text === undefined
        ? []
        : [
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: text },
            { type: 'text-end', id: 't1' },
          ]),
      ...calls.map((call) => ({
        type: 'tool-call',
        toolCallId: call.id,
        toolName: call.name,
        input: JSON.stringify(call.input),
      })),
      { type: 'finish', finishReason: TOOL_CALLS, usage: USAGE },
    ],
  }
}
function textStep(text: string): { parts: unknown[] } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: END_TURN, usage: USAGE },
    ],
  }
}
const PROPOSE_STANDUP = toolStep([{ id: 'c1', name: 'proposeEvent', input: STANDUP }])
const ANSWERED = textStep('Done.')

type Trigger = 'submit-message' | 'regenerate-message'

interface Answer {
  readonly status: number
  readonly body: string
}

/** One request, its body drained and its after() work awaited. */
async function send(content: string, trigger?: Trigger, id?: string): Promise<Answer> {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never)
  afterTasks.length = 0
  const response = await POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content, ...(id ? { id } : {}) }],
        conversationId: CONVO_ID,
        ...(trigger ? { trigger } : {}),
      }),
      headers: { 'content-type': 'application/json' },
    }),
  )
  const body = await response.text()
  await Promise.all(afterTasks)
  return { status: response.status, body }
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
    expect(context).toEqual({ type: 'text', text: 'test-context-block' })
    return { role, content: words.map(({ text }) => text).join('\n') }
  })
}

/** Rows already in the conversation, oldest first, as an earlier session left them. */
function seed(rows: ReadonlyArray<readonly [string, unknown]>): void {
  for (const [role, content] of rows) {
    store.rows.push({ id: randomUUID(), conversationId: CONVO_ID, role, content, seq: ++store.seq })
  }
}

interface Chunk {
  readonly type: string
  readonly output?: unknown
}

function chunks(body: string): Chunk[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Chunk)
}

/** The UI stream chunks of a response body, by type. */
function chunkTypes(body: string): string[] {
  return chunks(body).map(({ type }) => type)
}

/** What the response's one tool answered: the fields the action card draws from. */
function cardOutput(body: string): ActionCardFields {
  const answered = chunks(body).find(({ type }) => type === 'tool-output-available')
  expect(answered?.output).toHaveProperty('version')
  return answered!.output as ActionCardFields
}

beforeEach(() => {
  vi.clearAllMocks()
  // A zero balance queued for a request that never reads it must not leak into the next case.
  vi.mocked(getTokenBalance).mockReset().mockResolvedValue(100)
  store.rows = []
  store.seq = 0
  model.plan = []
  model.calls = 0
})

describe('POST /api/chat: a proposal card ends the turn (cybond-specs#52)', () => {
  it('a step that proposes an event is the last model call, charged, with no error', async () => {
    model.plan = [PROPOSE_STANDUP]
    const answer = await send('Book a standup')
    expect(model.calls).toBe(1)
    expect(answer.status).toBe(200)
    expect(chunkTypes(answer.body)).toContain('tool-output-available')
    expect(chunkTypes(answer.body)).not.toContain('error')
    expect(charges).toHaveBeenCalledOnce()
    expect(charges).toHaveBeenCalledWith('u1', STEP_CHARGE)
    expect(stored()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: PROPOSED_STANDUP },
    ])
  })

  it('stores the proposal line but does not stream it: live, the card already shows it', async () => {
    model.plan = [PROPOSE_STANDUP]
    const answer = await send('Book a standup')
    expect(chunkTypes(answer.body)).not.toContain('text-delta')
    expect(answer.body).not.toContain('Proposed:')
  })

  it('a typed reply to an open card carries the proposal to the next request', async () => {
    model.plan = [PROPOSE_STANDUP, ANSWERED]
    await send('Book a standup')
    await send('Make it 10 instead')
    expect(model.calls).toBe(2)
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: PROPOSED_STANDUP },
      { role: 'user', content: 'Make it 10 instead' },
    ])
    expect(charges).toHaveBeenCalledTimes(2)
  })

  it('keeps earlier text and adds the line when only the stopping step had none', async () => {
    model.plan = [
      toolStep([{ id: 'c1', name: 'getWeekSchedule', input: {} }], 'Let me look.'),
      PROPOSE_STANDUP,
    ]
    await send('Book a standup')
    expect(model.calls).toBe(2)
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: `Let me look.\n${PROPOSED_STANDUP}`,
    })
  })

  it('names a proposed measure entry and a proposed change in the stored reply', async () => {
    const running = { id: MEASURE_ID, name: 'Running', dimension: 'distance', freeUnit: null }
    vi.mocked(getCyMeasure).mockResolvedValueOnce(running as never)
    // The viewer's zone is UTC here, and a measure entry may not be for a later day.
    const today = new Date().toISOString().slice(0, DATE_KEY_LENGTH)
    const run = { measureId: MEASURE_ID, value: 5, unit: 'km', date: today }
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeMeasureEntry', input: run },
        { id: 'c2', name: 'proposeAction', input: DELETE_STANDUP },
      ]),
    ]
    await send('Log my run and drop the standup')
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: `Proposed: Log 5 km for Running on ${today}\n${PROPOSED_DELETE}`,
    })
  })

  it('a step with text and a proposal stores the text, then the proposal line', async () => {
    model.plan = [
      toolStep(
        [
          { id: 'c1', name: 'proposeEvent', input: STANDUP },
          { id: 'c2', name: 'proposeEvent', input: LUNCH },
        ],
        'How about these?',
      ),
    ]
    await send('Book a standup and lunch')
    expect(model.calls).toBe(1)
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: `How about these?\n${PROPOSED_STANDUP}\n${PROPOSED_LUNCH}`,
    })
  })

  it('two proposals in one step both reach the browser', async () => {
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeEvent', input: STANDUP },
        { id: 'c2', name: 'proposeEvent', input: LUNCH },
      ]),
    ]
    const answer = await send('Book a standup and lunch')
    expect(model.calls).toBe(1)
    expect(chunkTypes(answer.body).filter((type) => type === 'tool-output-available')).toHaveLength(
      2,
    )
    expect(answer.body).toContain('"title":"Standup"')
    expect(answer.body).toContain('"title":"Lunch"')
    expect(charges).toHaveBeenCalledOnce()
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: `${PROPOSED_STANDUP}\n${PROPOSED_LUNCH}`,
    })
  })

  it('a proposed action ends the turn too', async () => {
    model.plan = [
      toolStep([
        {
          id: 'c1',
          name: 'proposeAction',
          input: DELETE_STANDUP,
        },
      ]),
    ]
    await send('Delete my standup')
    expect(model.calls).toBe(1)
  })

  it('a proposal the tool refused lets the model explain, as before', async () => {
    vi.mocked(getCyMeasure).mockResolvedValueOnce(null)
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeMeasureEntry', input: { measureId: MEASURE_ID, value: 5 } },
      ]),
      textStep('I could not find that measure.'),
    ]
    await send('Log my run')
    expect(model.calls).toBe(2)
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: 'I could not find that measure.',
    })
    expect(charges).toHaveBeenCalledWith('u1', 2 * STEP_CHARGE)
  })

  it('two proposed habits end the turn, draw both and store a line for each', async () => {
    const reading = {
      title: 'Evening reading',
      date: '2027-01-04',
      sessions: [{ day: 'Mon', start: '21:00', minutes: 20 }],
    }
    const walk = {
      ...reading,
      title: 'Walk',
      sessions: [{ day: 'Tue', start: '07:00', minutes: 30 }],
    }
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeHabit', input: reading },
        { id: 'c2', name: 'proposeHabit', input: walk },
      ]),
    ]
    const answer = await send('Help me read and walk more')
    expect(model.calls).toBe(1)
    expect(chunkTypes(answer.body).filter((type) => type === 'tool-output-available')).toHaveLength(
      2,
    )
    expect(charges).toHaveBeenCalledExactlyOnceWith('u1', STEP_CHARGE)
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: [
        'Proposed: Evening reading — habit from 2027-01-04, Mon 21:00–21:20',
        'Proposed: Walk — habit from 2027-01-04, Tue 07:00–07:30',
      ].join('\n'),
    })
  })

  it('a habit the tool refused lets the model try again', async () => {
    const session = { day: 'Mon', start: '21:00', minutes: 20 }
    const twice = { title: 'Reading', date: '2027-01-04', sessions: [session, session] }
    model.plan = [
      toolStep([{ id: 'c1', name: 'proposeHabit', input: twice }]),
      toolStep([{ id: 'c2', name: 'proposeHabit', input: { ...twice, sessions: [session] } }]),
    ]
    await send('Help me read more')
    expect(model.calls).toBe(2)
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: 'Proposed: Reading — habit from 2027-01-04, Mon 21:00–21:20',
    })
  })

  it('a drawn card beside a refused sibling lets the model explain the refusal', async () => {
    vi.mocked(getCyMeasure).mockResolvedValueOnce(null)
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeEvent', input: STANDUP },
        { id: 'c2', name: 'proposeMeasureEntry', input: { measureId: MEASURE_ID, value: 5 } },
      ]),
      textStep('The standup is ready; I could not find that measure.'),
    ]
    const answer = await send('Book a standup and log my run')
    expect(model.calls).toBe(2)
    expect(answer.body).toContain('"title":"Standup"')
    expect(stored().at(-1)).toEqual({
      role: 'assistant',
      content: 'The standup is ready; I could not find that measure.',
    })
  })

  it('a read tool still gets its follow-up step', async () => {
    model.plan = [
      toolStep([{ id: 'c1', name: 'getWeekSchedule', input: {} }]),
      textStep('Your week is clear.'),
    ]
    await send('What is on this week?')
    expect(model.calls).toBe(2)
  })
})

describe('POST /api/chat: a card line that only records (cybond-specs#52)', () => {
  it.each([
    ['a confirmed event', CONFIRMED_STANDUP],
    ['a logged measure', CONFIRMED_RUN],
    ['a confirmed habit', '[CONFIRMED] Walk — habit from 2027-01-04, Tue 07:00–07:30'],
    ['a denial naming the event card', DENY_STANDUP],
    ['a denial naming the measure card', '[DENY] Log 5 km for Running on 2027-01-05'],
    ['a denial naming the action card', '[DENY] Delete the standup · 2027-01-05'],
    ['an older bare denial', '[DENY]'],
  ])('%s is stored with no model call and no charge', async (_, line) => {
    const answer = await send(line)
    expect(answer.status).toBe(200)
    expect(model.calls).toBe(0)
    expect(streamText).not.toHaveBeenCalled()
    expect(charges).not.toHaveBeenCalled()
    expect(stored()).toEqual([{ role: 'user', content: line }])
    expect(chunkTypes(answer.body)).toEqual(['start', 'finish'])
  })

  it.each([`${DENY_STANDUP} reason: too early`, '[DENY] reason: too early'])(
    'a denial with a reason still gets a reply: %j',
    async (line) => {
      model.plan = [ANSWERED]
      await send(line)
      expect(model.calls).toBe(1)
      expect(charges).toHaveBeenCalledOnce()
    },
  )

  it.each(['[CONFIRMED] ', '[DENY] '])(
    'an over-long %j line takes the paid path: a 402 at zero balance, nothing stored',
    async (prefix) => {
      vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
      const answer = await send(`${prefix}${'x'.repeat(OVER_LONG)}`)
      expect(answer.status).toBe(402)
      expect(stored()).toEqual([])
      expect(model.calls).toBe(0)
    },
  )

  // The line is built as the action card builds it, from the output the route
  // streamed for it (tool-result-renderer.tsx): no model call follows a confirm.
  it.each([
    ['a delete', DELETE_STANDUP],
    ['an update whose line is cut to fit', LONG_UPDATE_STANDUP],
  ])("an action card's [CONFIRMED] line for %s asks no model", async (_, input) => {
    model.plan = [toolStep([{ id: 'c1', name: 'proposeAction', input }])]
    const proposed = await send('Change my standup')
    const line = confirmedLine(actionCardSummary(cardOutput(proposed.body)))
    const answer = await send(line)
    expect(model.calls).toBe(1)
    expect(streamText).toHaveBeenCalledOnce()
    expect(charges).toHaveBeenCalledOnce()
    expect(stored().at(-1)).toEqual({ role: 'user', content: line })
    expect(chunkTypes(answer.body)).toEqual(['start', 'finish'])
  })

  // The model names the standup by its ref; the card it draws, and so its
  // confirm, carries the event's id, never the ref (cybond-specs#52).
  it('streams the card with the event id the ref stands for', async () => {
    model.plan = [toolStep([{ id: 'c1', name: 'proposeAction', input: DELETE_STANDUP }])]
    const proposed = await send('Delete my standup')
    expect(cardOutput(proposed.body)).toMatchObject({
      entityType: 'event',
      entityId: '6c1f9d2a-8b3e-4f5a-9d7c-1e2b3c4d5e6f',
    })
  })

  // cybond-specs#50: "Confirm all" sends one line naming every card it wrote,
  // built from the outputs the route streamed, as the batch control builds it.
  it('a "Confirm all" line for cards proposed in one step asks no model', async () => {
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeAction', input: DELETE_STANDUP },
        { id: 'c2', name: 'proposeAction', input: LONG_UPDATE_STANDUP },
      ]),
    ]
    const proposed = await send('Clear out my standups')
    const outputs = chunks(proposed.body)
      .filter(({ type }) => type === 'tool-output-available')
      .map(({ output }) => actionCardSummary(output as ActionCardFields))
    expect(outputs).toHaveLength(2)
    const line = confirmedLines(outputs)
    const answer = await send(line)
    expect(answer.status).toBe(200)
    expect(model.calls).toBe(1)
    expect(streamText).toHaveBeenCalledOnce()
    expect(charges).toHaveBeenCalledOnce()
    expect(stored().at(-1)).toEqual({ role: 'user', content: line })
    expect(stored().filter(({ role }) => role === 'user')).toHaveLength(2)
    expect(chunkTypes(answer.body)).toEqual(['start', 'finish'])
  })

  it('a confirmed line naming more cards than one batch takes the paid path', async () => {
    vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
    const line = confirmedLines(Array.from({ length: MAX_BULK_ACTIONS + 1 }, () => 'Delete x'))
    const answer = await send(line)
    expect(answer.status).toBe(402)
    expect(stored()).toEqual([])
    expect(model.calls).toBe(0)
  })

  it('a [CONFIRM] line still asks the model, which does the write', async () => {
    model.plan = [ANSWERED]
    await send('[CONFIRM] Delete the standup')
    expect(model.calls).toBe(1)
  })

  it('the next turn carries the confirmed line to the model', async () => {
    model.plan = [
      toolStep([{ id: 'c1', name: 'proposeEvent', input: STANDUP }], 'How about 9?'),
      ANSWERED,
    ]
    await send('Book a standup')
    await send(CONFIRMED_STANDUP)
    await send('And lunch?')
    expect(model.calls).toBe(2)
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: `How about 9?\n${PROPOSED_STANDUP}` },
      { role: 'user', content: `${CONFIRMED_STANDUP}\nAnd lunch?` },
    ])
  })

  it('a card proposed with no text: the next request still names the declined proposal', async () => {
    model.plan = [PROPOSE_STANDUP, ANSWERED]
    await send('Book a standup')
    await send(DENY_STANDUP)
    await send('Later then')
    expect(model.calls).toBe(2)
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: PROPOSED_STANDUP },
      { role: 'user', content: `${DENY_STANDUP}\nLater then` },
    ])
  })

  it('a card proposed with no text: a reasoned denial reaches the model with the proposal', async () => {
    model.plan = [PROPOSE_STANDUP, ANSWERED]
    await send('Book a standup')
    await send(`${DENY_STANDUP} reason: too early`)
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: PROPOSED_STANDUP },
      { role: 'user', content: `${DENY_STANDUP} reason: too early` },
    ])
  })

  // A card drawn before cybond-specs#52 still sends [CONFIRM], which the model acts on.
  it('an action proposed with no text: the confirm line names what is confirmed', async () => {
    model.plan = [toolStep([{ id: 'c1', name: 'proposeAction', input: DELETE_STANDUP }]), ANSWERED]
    await send('Delete my standup')
    await send('[CONFIRM] Delete the standup · 2027-01-05')
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Delete my standup' },
      { role: 'assistant', content: PROPOSED_DELETE },
      { role: 'user', content: '[CONFIRM] Delete the standup · 2027-01-05' },
    ])
  })

  it('two cards denied in a row both reach the model', async () => {
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeEvent', input: STANDUP },
        { id: 'c2', name: 'proposeEvent', input: LUNCH },
      ]),
      ANSWERED,
    ]
    await send('Book a standup and lunch')
    await send(DENY_STANDUP)
    await send(DENY_LUNCH)
    await send('Neither works')
    expect(stored().filter((row) => row.role === 'user')).toHaveLength(4)
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup and lunch' },
      { role: 'assistant', content: `${PROPOSED_STANDUP}\n${PROPOSED_LUNCH}` },
      { role: 'user', content: `${DENY_STANDUP}\n${DENY_LUNCH}\nNeither works` },
    ])
  })

  it('two identical cards confirmed in a row both reach the model', async () => {
    model.plan = [
      toolStep([
        { id: 'c1', name: 'proposeEvent', input: STANDUP },
        { id: 'c2', name: 'proposeEvent', input: STANDUP },
      ]),
      ANSWERED,
    ]
    await send('Book two standups')
    await send(CONFIRMED_STANDUP)
    await send(CONFIRMED_STANDUP)
    await send('Thanks')
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book two standups' },
      { role: 'assistant', content: `${PROPOSED_STANDUP}\n${PROPOSED_STANDUP}` },
      { role: 'user', content: `${CONFIRMED_STANDUP}\n${CONFIRMED_STANDUP}\nThanks` },
    ])
  })

  it('the next turn carries an older bare denial to the model', async () => {
    model.plan = [
      toolStep([{ id: 'c1', name: 'proposeEvent', input: STANDUP }], 'How about 9?'),
      ANSWERED,
    ]
    await send('Book a standup')
    await send('[DENY]')
    await send('Later then')
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: 'Book a standup' },
      { role: 'assistant', content: `How about 9?\n${PROPOSED_STANDUP}` },
      { role: 'user', content: '[DENY]\nLater then' },
    ])
  })

  it('a resent line is stored once and told so', async () => {
    const id = randomUUID()
    await send(CONFIRMED_STANDUP, 'submit-message', id)
    const again = await send(CONFIRMED_STANDUP, 'submit-message', id)
    expect(again.status).toBe(409)
    expect(stored()).toEqual([{ role: 'user', content: CONFIRMED_STANDUP }])
    expect(model.calls).toBe(0)
  })

  it('a Retry of a stored line stores nothing more and asks no model', async () => {
    const id = randomUUID()
    await send(CONFIRMED_STANDUP, 'submit-message', id)
    const retried = await send(CONFIRMED_STANDUP, 'regenerate-message', id)
    expect(retried.status).toBe(200)
    expect(stored()).toEqual([{ role: 'user', content: CONFIRMED_STANDUP }])
    expect(model.calls).toBe(0)
  })

  it('reads no balance, so a line records even at zero credits', async () => {
    vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
    const answer = await send(CONFIRMED_STANDUP)
    expect(answer.status).toBe(200)
    expect(getTokenBalance).not.toHaveBeenCalled()
    expect(stored()).toEqual([{ role: 'user', content: CONFIRMED_STANDUP }])
  })

  it('ends the turn: the expiry is bumped and the lock freed once', async () => {
    await send(CONFIRMED_STANDUP)
    expect(bumpConversationExpiryForUser).toHaveBeenCalledOnce()
    expect(lockRelease).toHaveBeenCalledOnce()
  })

  it('still meets the rate limiter, which fails closed', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('redis down'))
    const answer = await send(CONFIRMED_STANDUP)
    expect(answer.status).toBe(503)
    expect(stored()).toEqual([])
  })

  it('still meets the turn lock: a line sent mid-turn is a 409 for the queue to retry', async () => {
    vi.mocked(acquireChatTurnLock).mockResolvedValueOnce({ status: 'busy' })
    const answer = await send(CONFIRMED_STANDUP)
    expect(answer.status).toBe(409)
    expect(stored()).toEqual([])
    expect(model.calls).toBe(0)
  })
})

// A card line can be sent past a turn that failed or was cut off (the client
// lets it by once its Retry is passed over). Recorded with no model call, it
// would strand that question: never answered, and its Retry gone. So a line
// records only when no unanswered question comes before it; otherwise it takes
// the normal paid path, and that one reply answers the question too.
describe('POST /api/chat: a card line behind an unanswered question (cybond-specs#52)', () => {
  const QUESTION = 'What is on Tuesday?'

  it('after a failed turn, the line gets a reply that answers the stranded question', async () => {
    await send(QUESTION)
    expect(stored()).toEqual([{ role: 'user', content: QUESTION }])
    model.plan = [ANSWERED]
    model.calls = 0
    const answer = await send(CONFIRMED_STANDUP)
    expect(answer.status).toBe(200)
    expect(model.calls).toBe(1)
    expect(charges).toHaveBeenCalledOnce()
    expect(lastModelTurns()).toEqual([
      { role: 'user', content: `${QUESTION}\n${CONFIRMED_STANDUP}` },
    ])
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Done.' })
  })

  it.each([
    [
      'a turn cut off',
      [
        ['user', QUESTION],
        ['cut_off', ''],
      ],
    ],
    [
      'an earlier card line',
      [
        ['user', QUESTION],
        ['user', DENY_LUNCH],
      ],
    ],
  ] as const)('looks past %s to the stranded question', async (_, rows) => {
    seed(rows)
    model.plan = [ANSWERED]
    await send(CONFIRMED_STANDUP)
    expect(model.calls).toBe(1)
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Done.' })
  })

  it.each([
    [
      'a reply',
      [
        ['user', QUESTION],
        ['assistant', 'Nothing yet.'],
      ],
    ],
    [
      'a card alone (its empty reply row)',
      [
        ['user', 'Book a standup'],
        ['assistant', ''],
      ],
    ],
    ['nothing at all', []],
  ] as const)('still records with no model call after %s', async (_, rows) => {
    seed(rows)
    const answer = await send(CONFIRMED_STANDUP)
    expect(answer.status).toBe(200)
    expect(model.calls).toBe(0)
    expect(charges).not.toHaveBeenCalled()
    expect(stored().at(-1)).toEqual({ role: 'user', content: CONFIRMED_STANDUP })
  })

  it('takes the paid path at zero balance too: a 402, and the line is not stored', async () => {
    seed([['user', QUESTION]])
    vi.mocked(getTokenBalance).mockResolvedValueOnce(0)
    const answer = await send(DENY_STANDUP)
    expect(answer.status).toBe(402)
    expect(model.calls).toBe(0)
    expect(stored()).toEqual([{ role: 'user', content: QUESTION }])
  })
})

// cybond-specs#60: one long request ("on every day of next week, move this,
// add that, trim the rest") read the week, then the next step spent its whole
// output cap on thinking and a tool call it never finished (finish 'length').
// No card was drawn and nothing was written, yet the turn was stored, charged
// and shown as a finished answer, with no error and no Retry. A turn whose
// LAST step was cut by the cap or said nothing is failed when it drew no card
// and wrote nothing; one that wrote to the calendar stays answered and charged
// (its Retry would write twice), and the browser is told Cy stopped early.
describe('POST /api/chat: a turn whose last step was cut short (cybond-specs#60)', () => {
  const PLAN_WEEK =
    'For every day next week: move Morning run to 7, add Team sync, trim Lunch to 30 minutes.'
  const START = { type: 'stream-start', warnings: [] }
  const LENGTH = { unified: 'length', raw: 'max_tokens' }
  const THINKING = [
    { type: 'reasoning-start', id: 'r1' },
    { type: 'reasoning-delta', id: 'r1', delta: 'Monday: Morning run moves, Team sync goes in at' },
    { type: 'reasoning-end', id: 'r1' },
  ]
  /** The read the reply opened with: a line of text, then the goals. */
  const READ = toolStep([{ id: 'c1', name: 'getGoals', input: {} }], "I'll pull your goals first.")
  /** A step the cap cut while it was still writing a proposal's input. */
  const CAPPED = {
    parts: [
      START,
      ...THINKING,
      { type: 'tool-input-start', id: 'c2', toolName: 'proposeAction' },
      { type: 'tool-input-delta', id: 'c2', delta: '{"entityId":"e1","operation":"upd' },
      { type: 'finish', finishReason: LENGTH, usage: USAGE },
    ],
  }
  /** A step that thought and then ended with nothing said. */
  const BLANK = {
    parts: [START, ...THINKING, { type: 'finish', finishReason: END_TURN, usage: USAGE }],
  }
  /**
   * A first step that drew a card and said a line. The card is drawn there: a
   * step the cap cuts runs none of its tool calls, a complete one included.
   */
  const DREW_CARD = toolStep(
    [
      {
        id: 'c1',
        name: 'showLifeBalance',
        input: { categories: [{ label: 'Work', minutes: 60 }] },
      },
    ],
    'Here is your week.',
  )
  // Cy writes only for a [CONFIRM] line (cybond-specs#52), so the write cases send one.
  const CONFIRM_DELETE = '[CONFIRM] Delete the standup · 2027-01-05'
  const DELETE = toolStep([
    {
      id: 'c3',
      name: 'deleteEvent',
      input: { id: 'e1', expectedTitle: 'Standup', expectedStart: '2027-01-05 09:00' },
    },
  ])

  interface FinishChunk {
    readonly type: string
    readonly messageMetadata?: unknown
  }
  const finishChunk = (body: string): FinishChunk | undefined =>
    (chunks(body) as FinishChunk[]).find(({ type }) => type === 'finish')

  beforeEach(() => {
    vi.mocked(getCyGoals).mockResolvedValue({ goals: [] } as never)
  })

  it.each([
    ['the cap cut its last step mid tool call', CAPPED],
    ['its last step said nothing', BLANK],
  ])(
    'a read, then %s: failed, not stored or charged, and the browser offers Retry',
    async (_, last) => {
      model.plan = [READ, last]
      const answer = await send(PLAN_WEEK)
      expect(model.calls).toBe(2)
      expect(answer.status).toBe(200)
      expect(answer.body).toContain(
        JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
      )
      expect(charges).not.toHaveBeenCalled()
      expect(stored()).toEqual([{ role: 'user', content: PLAN_WEEK }])
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ weighted: 2 * STEP_CHARGE, failed: true, refused: false }),
        'chat token usage',
      )
    },
  )

  it('its Retry runs the question again, charged once', async () => {
    model.plan = [READ, CAPPED, ANSWERED]
    const id = randomUUID()
    await send(PLAN_WEEK, undefined, id)
    const retried = await send(PLAN_WEEK, 'regenerate-message', id)
    expect(retried.status).toBe(200)
    expect(model.calls).toBe(3)
    expect(charges).toHaveBeenCalledExactlyOnceWith('u1', STEP_CHARGE)
    expect(stored()).toEqual([
      { role: 'user', content: PLAN_WEEK },
      { role: 'assistant', content: 'Done.' },
    ])
  })

  it('a cut step after a calendar write stays answered and charged, and says Cy stopped early', async () => {
    model.plan = [DELETE, CAPPED]
    const answer = await send(CONFIRM_DELETE)
    expect(deleteChatEvent).toHaveBeenCalledOnce()
    expect(chunkTypes(answer.body)).not.toContain('error')
    expect(finishChunk(answer.body)?.messageMetadata).toEqual({ stoppedEarly: true })
    expect(charges).toHaveBeenCalledExactlyOnceWith('u1', 2 * STEP_CHARGE)
    expect(stored()).toEqual([
      { role: 'user', content: CONFIRM_DELETE },
      { role: 'assistant', content: '' },
    ])
  })

  it('a write the tool refused wrote nothing, so a cut step after it fails the turn', async () => {
    vi.mocked(deleteChatEvent).mockResolvedValueOnce({ error: 'Not found' })
    model.plan = [DELETE, BLANK]
    const answer = await send(CONFIRM_DELETE)
    expect(deleteChatEvent).toHaveBeenCalledOnce()
    expect(answer.body).toContain(
      JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
    )
    expect(charges).not.toHaveBeenCalled()
    expect(stored()).toEqual([{ role: 'user', content: CONFIRM_DELETE }])
  })

  it('a cut step after a drawn card stays answered, with no note', async () => {
    model.plan = [DREW_CARD, CAPPED]
    const answer = await send(PLAN_WEEK)
    expect(chunkTypes(answer.body)).toContain('tool-output-available')
    expect(chunkTypes(answer.body)).not.toContain('error')
    expect(finishChunk(answer.body)?.messageMetadata).toBeUndefined()
    expect(charges).toHaveBeenCalledExactlyOnceWith('u1', 2 * STEP_CHARGE)
    expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Here is your week.' })
  })

  // The step limit ends a turn on its last tool calls, with no step left to explain them.
  describe('a turn that stopped at its step limit', () => {
    const STEP_LIMIT = getMode('advisor').maxSteps
    /** Asks for goals that cannot be read, so the tool throws. */
    const FAILED_READ = toolStep([{ id: 'c1', name: 'getGoals', input: {} }])
    /** Names an event the turn has no ref for, so the tool refuses. */
    const REFUSED_CARD = toolStep([
      { id: 'c1', name: 'proposeAction', input: { ...DELETE_STANDUP, entityId: 'e99' } },
    ])
    const UNTIL_LIMIT = (first: { parts: unknown[] }, rest: { parts: unknown[] }) => [
      first,
      ...Array.from({ length: STEP_LIMIT - 1 }, () => rest),
    ]

    it.each([
      ['refused', REFUSED_CARD],
      ['thrown', FAILED_READ],
    ])(
      'on %s calls, nothing shown: not stored or charged, and Retry runs it again',
      async (_, step) => {
        vi.mocked(getCyGoals).mockRejectedValue(new Error('no goals'))
        model.plan = [...UNTIL_LIMIT(step, step), ANSWERED]
        const id = randomUUID()
        const answer = await send(PLAN_WEEK, undefined, id)
        expect(model.calls).toBe(STEP_LIMIT)
        expect(answer.body).toContain(
          JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
        )
        expect(charges).not.toHaveBeenCalled()
        expect(stored()).toEqual([{ role: 'user', content: PLAN_WEEK }])
        expect(lockRelease).toHaveBeenCalledOnce()
        expect(logger.info).toHaveBeenCalledWith(
          expect.objectContaining({
            weighted: STEP_LIMIT * STEP_CHARGE,
            failed: true,
            ending: 'failed',
          }),
          'chat token usage',
        )

        const retried = await send(PLAN_WEEK, 'regenerate-message', id)
        expect(chunkTypes(retried.body)).not.toContain('error')
        expect(charges).toHaveBeenCalledExactlyOnceWith('u1', STEP_CHARGE)
        expect(stored().at(-1)).toEqual({ role: 'assistant', content: 'Done.' })
      },
    )

    it.each([
      ['a card', DREW_CARD, 'Here is your week.'],
      ['a line of text', READ, "I'll pull your goals first."],
    ])('after %s: stored and charged as before, with no note', async (_, first, content) => {
      model.plan = UNTIL_LIMIT(first, REFUSED_CARD)
      const answer = await send(PLAN_WEEK)
      expect(chunkTypes(answer.body)).not.toContain('error')
      expect(finishChunk(answer.body)?.messageMetadata).toBeUndefined()
      expect(charges).toHaveBeenCalledExactlyOnceWith('u1', STEP_LIMIT * STEP_CHARGE)
      expect(stored().at(-1)).toEqual({ role: 'assistant', content })
    })

    it('after a calendar write: charged, one empty row, and says Cy stopped early', async () => {
      model.plan = UNTIL_LIMIT(DELETE, REFUSED_CARD)
      const answer = await send(CONFIRM_DELETE)
      expect(deleteChatEvent).toHaveBeenCalledOnce()
      expect(chunkTypes(answer.body)).not.toContain('error')
      expect(finishChunk(answer.body)?.messageMetadata).toEqual({ stoppedEarly: true })
      expect(charges).toHaveBeenCalledExactlyOnceWith('u1', STEP_LIMIT * STEP_CHARGE)
      expect(stored().at(-1)).toEqual({ role: 'assistant', content: '' })
    })
  })

  it('a reply that ends with something said is answered as before, with no note', async () => {
    model.plan = [READ, ANSWERED]
    const answer = await send(PLAN_WEEK)
    expect(chunkTypes(answer.body)).not.toContain('error')
    expect(finishChunk(answer.body)?.messageMetadata).toBeUndefined()
    expect(charges).toHaveBeenCalledExactlyOnceWith('u1', 2 * STEP_CHARGE)
  })
})
