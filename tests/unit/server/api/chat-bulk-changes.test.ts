// cybond-specs#60: one request that changes a whole week of events (most of
// them shifted, some deleted) must finish in the chat, or stop cleanly so a
// "continue" finishes it with no change made twice. The route against the REAL
// AI SDK streamText and an offline mock model, over in-memory messages and
// events tables: the proposal reads and the confirm checks are the real ones,
// and only the two calendar writes are stood in for, on the same table.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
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

interface EventRow {
  readonly id: string
  readonly userId: string
  readonly title: string
  startAt: Date
  endAt: Date
  readonly allDay: boolean
  readonly location: string | null
  readonly description: string | null
  readonly color: string | null
  readonly status: string
  readonly fixed: boolean
  readonly details: unknown
}

const { store, calendar, model, afterTasks } = vi.hoisted(() => ({
  store: { rows: [] as StoredRow[], seq: 0 },
  calendar: new Map<string, EventRow>(),
  model: { plan: [] as Array<{ parts: unknown[] }>, calls: 0 },
  afterTasks: [] as unknown[],
}))

/** The caller's live events, earliest first: the order the context block shows them in. */
const shownIds = vi.hoisted(
  () => (): string[] =>
    [...calendar.values()]
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
      .map(({ id }) => id),
)

// The messages table as in chat-card-turns.test.ts, plus an events table: a
// read of events returns the rows whose id is among the query's params and
// whose owner is too, so the real readChatTarget(s) select the caller's own.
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
  const eventsAmong = (params: unknown[], projection: Record<string, unknown>): unknown[] =>
    [...calendar.values()]
      .filter((row) => params.includes(row.id) && params.includes(row.userId))
      .map((row) =>
        Object.fromEntries(Object.keys(projection).map((key) => [key, row[key as 'id']])),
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
          const isEvents = table === schema.events
          const query = {
            innerJoin: () => query,
            where: (condition: unknown) => {
              params = paramsOf(condition)
              return query
            },
            orderBy: () => query,
            limit: async (n: number) =>
              isEvents ? eventsAmong(params, projection!).slice(0, n) : newestFirst(n, projection),
            then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve(
                isEvents ? eventsAmong(params, projection!) : replayWindow(params),
              ).then(resolve, reject),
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
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(async () => ({ status: 'held', release: async () => {} })),
  getChatTurnInFlight: vi.fn(async () => null),
}))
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
// The block lists the caller's live events, so the turn's ref table names
// them e1, e2, ... earliest first, as the real block does for its week.
vi.mock('@/lib/chat/context-builder', () => ({
  buildContextBlock: vi.fn(async (_zone: string, refs: TurnRefs) => {
    for (const id of shownIds()) refs.events.refFor(id)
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
// The two calendar writes, on the same table, refusing a fixed event as the
// real ones do in their WHERE. The limiter always allows the confirm.
vi.mock('@/server/chat-event-writes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/chat-event-writes')>()
  return {
    ...actual,
    countChatConfirm: vi.fn(async () => true),
    updateChatEvent: vi.fn(async (_userId: string, update: ChatEventUpdate) => {
      const row = calendar.get(update.id)
      if (row === undefined) return { error: 'Not found' }
      if (row.fixed) return { error: actual.CHAT_FIXED_REFUSAL }
      if (update.startAt !== undefined) row.startAt = new Date(update.startAt)
      if (update.endAt !== undefined) row.endAt = new Date(update.endAt)
      return { data: { success: true } }
    }),
    deleteChatEvent: vi.fn(async (_userId: string, id: string) => {
      const row = calendar.get(id)
      if (row === undefined) return { error: 'Not found' }
      if (row.fixed) return { error: actual.CHAT_FIXED_REFUSAL }
      calendar.delete(id)
      return { data: { success: true } }
    }),
  }
})

import { auth } from '@/auth'
import type { ChargedReply } from '@/server/queries/tokens'
import type { TurnRefs } from '@/lib/chat/turn-refs'
import { deleteChatEvent, updateChatEvent, type ChatEventUpdate } from '@/server/chat-event-writes'
import { confirmChatActions } from '@/server/chat-action-writes'
import { CHAT_STREAM_ERROR_MESSAGE } from '@/lib/chat/stream-error'
import { actionCardSummary, confirmedLines } from '@/lib/chat/card-signal'
import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import type { ChangeProposal, ProposedChangeCard } from '@/lib/chat/change-proposal'
import { POST } from '@/app/api/chat/route'

const CONVO_ID = '9b2e4c6a-3d5f-4a7b-8c9d-0e1f2a3b4c5d'
const USER = 'u1'
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}
const STEP_CHARGE = 1200
const TOOL_CALLS = { unified: 'tool-calls', raw: 'tool_use' }
const END_TURN = { unified: 'stop', raw: 'end_turn' }
const LENGTH = { unified: 'length', raw: 'max_tokens' }

// A made-up week: Monday 2031-06-02 to Sunday 2031-06-08, twelve events a day,
// one starting on each hour from 07:00 to 18:00, 45 minutes long.
const WEEK_START_MS = Date.UTC(2031, 5, 2)
const DAYS = 7
const FIRST_HOUR = 7
const LAST_HOUR = 18
const EVENT_MINUTES = 45
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
/** The plan: delete what starts at 07:00 and 08:00, start the rest half an hour later. */
const DELETED_HOURS = new Set([7, 8])
const SHIFT_MINUTES = 30
const TITLES = ['Kite repair', 'Tide pool count', 'Seed swap', 'Lantern walk'] as const
/** Two events are fixed: a Wednesday delete and a Friday move, which Cy leaves alone. */
const FIXED_SLOTS = new Set(['2-7', '4-12'])

interface PlannedEvent {
  readonly id: string
  readonly day: number
  readonly hour: number
  readonly startMs: number
}

function eventId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

/** Fills the calendar with the week and returns its events as first written. */
function seedWeek(): PlannedEvent[] {
  const planned: PlannedEvent[] = []
  for (let day = 0; day < DAYS; day++) {
    for (let hour = FIRST_HOUR; hour <= LAST_HOUR; hour++) {
      const id = eventId(planned.length + 1)
      const startMs = WEEK_START_MS + day * DAY_MS + hour * HOUR_MS
      calendar.set(id, {
        id,
        userId: USER,
        title: `${TITLES[planned.length % TITLES.length]} ${planned.length + 1}`,
        startAt: new Date(startMs),
        endAt: new Date(startMs + EVENT_MINUTES * MINUTE_MS),
        allDay: false,
        location: null,
        description: null,
        color: null,
        status: 'pending',
        fixed: FIXED_SLOTS.has(`${day}-${hour}`),
        details: null,
      })
      planned.push({ id, day, hour, startMs })
    }
  }
  return planned
}

/** The ref this request's context block gives an event, or none once it is gone. */
function refOf(id: string): string | undefined {
  const index = shownIds().indexOf(id)
  return index === -1 ? undefined : `e${index + 1}`
}

const two = (n: number): string => String(n).padStart(2, '0')

/** An event as the model names it: its ref in this request's context, and its title. */
function named(id: string): { ref: string | undefined; title: string } {
  return { ref: refOf(id), title: calendar.get(id)!.title }
}

/**
 * The whole plan as the model writes it from this request's context: every
 * event it still sees that the plan names, the fixed ones included.
 */
function wholePlan(week: readonly PlannedEvent[]): unknown {
  const live = week.filter(({ id }) => refOf(id) !== undefined)
  const moveHours = [...new Set(live.map(({ hour }) => hour))].filter((h) => !DELETED_HOURS.has(h))
  return {
    delete: live.filter(({ hour }) => DELETED_HOURS.has(hour)).map(({ id }) => named(id)),
    move: moveHours.map((hour) => ({
      to: `${two(hour)}:${two(SHIFT_MINUTES)}`,
      refs: live.filter((event) => event.hour === hour).map(({ id }) => named(id)),
    })),
  }
}

/**
 * A relative shift as a careless model writes it: each event's start as the
 * context shows it NOW, plus the shift. Sent again after some moves were
 * confirmed, it names a second shift for those.
 */
function shiftedFromNow(ids: readonly string[]): unknown {
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const start = new Date(calendar.get(id)!.startAt.getTime() + SHIFT_MINUTES * MINUTE_MS)
    const to = `${two(start.getUTCHours())}:${two(start.getUTCMinutes())}`
    groups.set(to, [...(groups.get(to) ?? []), id])
  }
  return {
    move: [...groups].map(([to, group]) => ({ to, refs: group.map((id) => named(id)) })),
  }
}

function proposeStep(input: unknown): { parts: unknown[] } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'proposeChanges',
        input: JSON.stringify(input),
      },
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

/** The old shape's cost: the cap cut the step while it was still writing its call. */
const CAPPED = {
  parts: [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id: 'c1', toolName: 'proposeChanges' },
    { type: 'tool-input-delta', id: 'c1', delta: '{"delete":["e1","e2","e13","e14",' },
    { type: 'finish', finishReason: LENGTH, usage: USAGE },
  ],
}

interface Answer {
  readonly status: number
  readonly body: string
}

async function send(content: string): Promise<Answer> {
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  afterTasks.length = 0
  const response = await POST(
    new NextRequest('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content }], conversationId: CONVO_ID }),
      headers: { 'content-type': 'application/json' },
    }),
  )
  const body = await response.text()
  await Promise.all(afterTasks)
  return { status: response.status, body }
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

/** The one proposeChanges answer a response streamed. */
function proposal(body: string): ChangeProposal {
  const outputs = chunks(body).filter(({ type }) => type === 'tool-output-available')
  expect(outputs).toHaveLength(1)
  return outputs[0]!.output as ChangeProposal
}

/**
 * "Confirm all" as the card list does it: at most MAX_BULK_ACTIONS cards a
 * press, each sent back as its target, operation, version and changes; the
 * line naming the cards it wrote is then sent, which asks no model.
 */
async function confirmAll(cards: readonly ProposedChangeCard[]): Promise<void> {
  for (let at = 0; at < cards.length; at += MAX_BULK_ACTIONS) {
    const press = cards.slice(at, at + MAX_BULK_ACTIONS)
    const made = await confirmChatActions(
      USER,
      press.map(({ entityId, operation, version, changes }) => ({
        entityId,
        operation,
        version,
        ...(changes !== undefined && { changes }),
      })),
    )
    expect(made).toEqual({ results: press.map(() => ({ done: true })) })
    const answer = await send(confirmedLines(press.map(actionCardSummary)))
    expect(chunks(answer.body).map(({ type }) => type)).toEqual(['start', 'finish'])
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  store.rows = []
  store.seq = 0
  calendar.clear()
  model.plan = []
  model.calls = 0
})

describe('POST /api/chat: a whole week of changes (cybond-specs#60)', () => {
  const PLAN_WEEK =
    'Clear my 7 and 8 o’clock slots all week and start everything else 30 min later.'

  it('a cut step fails cleanly; "continue" cards the rest, and confirms apply each change once', async () => {
    const week = seedWeek()
    const fixed = week.filter(({ id }) => calendar.get(id)!.fixed).map(({ id }) => id)
    const changeable = week.filter(({ id }) => !fixed.includes(id))
    expect(week).toHaveLength(84)

    // 1. The step is cut mid call: nothing drawn, written, stored or charged; Retry is offered.
    model.plan = [CAPPED]
    const cut = await send(PLAN_WEEK)
    expect(cut.body).toContain(
      JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
    )
    expect(charges).not.toHaveBeenCalled()
    expect(calendar.size).toBe(84)

    // 2. "continue": one call names every change, and a card is drawn for each
    // but the two fixed events, which are named in a note instead.
    model.plan = [CAPPED, proposeStep(wholePlan(week))]
    const first = proposal((await send('continue')).body)
    expect(model.calls).toBe(2)
    expect(charges).toHaveBeenCalledExactlyOnceWith(USER, STEP_CHARGE)
    expect(first.cards).toHaveLength(changeable.length)
    expect(first.cards.map(({ entityId }) => entityId).sort()).toEqual(
      changeable.map(({ id }) => id).sort(),
    )
    expect(first.leftOut.fixed).toHaveLength(2)
    expect(
      first.notes.filter((note) => note.endsWith('is fixed; you can change it yourself.')),
    ).toHaveLength(2)
    expect(store.rows.at(-1)?.content).toEqual(
      first.cards.map((card) => `Proposed: ${actionCardSummary(card)}`).join('\n'),
    )
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()

    // 3. Two presses of "Confirm all" write the first 40, then the chat is left.
    const CONFIRMED_FIRST = 2 * MAX_BULK_ACTIONS
    await confirmAll(first.cards.slice(0, CONFIRMED_FIRST))
    expect(model.calls).toBe(2)

    // 4. "continue" again: the model names the whole plan once more, from what
    // it now sees. Only the changes not yet made come back as cards.
    model.plan.push(proposeStep(wholePlan(week)))
    const second = proposal((await send('continue')).body)
    expect(model.calls).toBe(3)
    const remaining = first.cards.slice(CONFIRMED_FIRST).map(({ entityId }) => entityId)
    expect(second.cards.map(({ entityId }) => entityId).sort()).toEqual([...remaining].sort())
    const movedAlready = first.cards
      .slice(0, CONFIRMED_FIRST)
      .filter(({ operation }) => operation === 'update').length
    expect(second.leftOut.done).toHaveLength(movedAlready)
    expect(second.notes).toContain(`${movedAlready} changes already made, left out.`)

    // 5. The rest is confirmed. Each change was made exactly once.
    await confirmAll(second.cards)
    const deletes = changeable.filter(({ hour }) => DELETED_HOURS.has(hour))
    const moves = changeable.filter(({ hour }) => !DELETED_HOURS.has(hour))
    expect(
      vi
        .mocked(deleteChatEvent)
        .mock.calls.map(([, id]) => id)
        .sort(),
    ).toEqual(deletes.map(({ id }) => id).sort())
    expect(
      vi
        .mocked(updateChatEvent)
        .mock.calls.map(([, { id }]) => id)
        .sort(),
    ).toEqual(moves.map(({ id }) => id).sort())
    for (const { id } of deletes) expect(calendar.has(id)).toBe(false)
    for (const { id, startMs } of moves) {
      expect(calendar.get(id)?.startAt).toEqual(new Date(startMs + SHIFT_MINUTES * MINUTE_MS))
      expect(calendar.get(id)?.endAt).toEqual(
        new Date(startMs + (SHIFT_MINUTES + EVENT_MINUTES) * MINUTE_MS),
      )
    }
    for (const id of fixed) {
      const { startMs } = week.find((event) => event.id === id)!
      expect(calendar.get(id)?.startAt).toEqual(new Date(startMs))
    }

    // 6. A last "continue" finds nothing left: the tool says so and Cy answers in words.
    model.plan.push(proposeStep(wholePlan(week)), textStep('All of it is done.'))
    const last = await send('continue')
    expect(model.calls).toBe(5)
    expect(last.body).toContain('No change left to propose.')
    expect(store.rows.at(-1)?.content).toBe('All of it is done.')
    expect(updateChatEvent).toHaveBeenCalledTimes(moves.length)
    expect(deleteChatEvent).toHaveBeenCalledTimes(deletes.length)
  })

  it('a card confirmed after its event changed is refused, not written over', async () => {
    const week = seedWeek()
    const target = week.find(({ day, hour }) => day === 0 && hour === 10)!
    model.plan = [proposeStep({ move: [{ to: '10:30', refs: [named(target.id)] }] })]
    const [card] = proposal((await send('Start Monday 10:00 half an hour later')).body).cards
    calendar.get(target.id)!.startAt = new Date(target.startMs + HOUR_MS)
    const made = await confirmChatActions(USER, [
      {
        entityId: card!.entityId,
        operation: card!.operation,
        version: card!.version,
        changes: card!.changes,
      },
    ])
    expect(made).toEqual({ results: [{ refused: 'changed' }] })
    expect(updateChatEvent).not.toHaveBeenCalled()
  })

  // Review of #1097: "an hour later" names no start, so a model sending it
  // again on "continue" computes it from the times it sees now, the moved
  // ones included. The route hands the tool this chat's confirmed cards, and
  // a move one of them already made is left out whatever time comes back.
  it('a relative shift sent again on "continue" never moves an event twice', async () => {
    const week = seedWeek()
    const monday = week.filter(({ day }) => day === 0).map(({ id }) => id)
    expect(monday).toHaveLength(12)

    model.plan = [proposeStep(shiftedFromNow(monday))]
    const first = proposal((await send('Start everything on Monday 30 minutes later')).body)
    expect(first.cards).toHaveLength(12)
    const CONFIRMED_FIRST = 5
    await confirmAll(first.cards.slice(0, CONFIRMED_FIRST))
    const movedFirst = first.cards.slice(0, CONFIRMED_FIRST).map(({ entityId }) => entityId)

    // The model shifts every Monday event from where it is now: the five
    // already moved would go another 30 minutes later.
    model.plan.push(proposeStep(shiftedFromNow(monday)))
    const second = proposal((await send('continue')).body)
    expect(second.cards.map(({ entityId }) => entityId).sort()).toEqual(
      monday.filter((id) => !movedFirst.includes(id)).sort(),
    )
    expect([...second.leftOut.done].sort()).toEqual(movedFirst.map((id) => refOf(id)!).sort())
    expect(second.notes).toContain(`${CONFIRMED_FIRST} changes already made, left out.`)

    await confirmAll(second.cards)
    expect(updateChatEvent).toHaveBeenCalledTimes(monday.length)
    for (const { id, startMs } of week.filter(({ day }) => day === 0)) {
      expect(calendar.get(id)?.startAt).toEqual(new Date(startMs + SHIFT_MINUTES * MINUTE_MS))
    }
  })

  // From @ai-sdk/anthropic 4.0.126 a call the output cap cut off is reported
  // with the input it had so far; the SDK rejects that input, and
  // stopAfterCappedStep keeps the rejection from starting another step.
  it('a capped step ending in a cut-off call with part of its input fails cleanly', async () => {
    seedWeek()
    const partial = '{"delete":[{"ref":"e1","title":"Kite repair 1"},{"ref":"e2"'
    model.plan = [
      {
        parts: [
          { type: 'stream-start', warnings: [] },
          { type: 'tool-input-start', id: 'c1', toolName: 'proposeChanges' },
          { type: 'tool-input-delta', id: 'c1', delta: partial },
          { type: 'tool-input-end', id: 'c1' },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'proposeChanges', input: partial },
          { type: 'finish', finishReason: LENGTH, usage: USAGE },
        ],
      },
      textStep('This step must never run.'),
    ]
    const answer = await send(PLAN_WEEK)
    expect(model.calls).toBe(1)
    expect(answer.body).toContain(
      JSON.stringify({ type: 'error', errorText: CHAT_STREAM_ERROR_MESSAGE }),
    )
    expect(chunks(answer.body).some(({ type }) => type === 'tool-output-available')).toBe(false)
    expect(charges).not.toHaveBeenCalled()
    expect(updateChatEvent).not.toHaveBeenCalled()
    expect(deleteChatEvent).not.toHaveBeenCalled()
    expect(calendar.size).toBe(84)
  })
})
