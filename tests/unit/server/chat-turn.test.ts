// The chat turn every caller shares (src/server/chat-turn.ts), run for a caller
// that has no session: `auth()`, the session's cookies and its zone all throw
// here, so a tool or a read that asks for one fails the turn. The real AI SDK,
// tools, context block and cores run over an offline mock model and a database
// that answers from memory by table.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { getTableName, type Table } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { convertArrayToReadableStream, type MockLanguageModelV4 } from 'ai/test'

type StreamResult = Awaited<ReturnType<MockLanguageModelV4['doStream']>>
type ModelPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never
type Row = Record<string, unknown>

const fake = vi.hoisted(() => ({
  plan: [] as unknown[][],
  calls: [] as unknown[],
  tasks: [] as unknown[],
  tables: {} as Record<string, Row[]>,
  inserted: [] as Array<{ table: string; row: Row }>,
  params: [] as Array<{ table: string; params: unknown[] }>,
}))

vi.mock('@/db', () => {
  const from = (table: Table) => {
    const name = getTableName(table)
    const query: Row = {}
    for (const step of [
      'innerJoin',
      'leftJoin',
      'unionAll',
      'orderBy',
      'limit',
      'groupBy',
      'offset',
    ]) {
      query[step] = () => query
    }
    query.where = (condition: unknown) => {
      if (condition !== undefined) {
        const { params } = new PgDialect().sqlToQuery(condition as never)
        fake.params.push({ table: name, params })
      }
      return query
    }
    query.then = (resolve: (rows: Row[]) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve(fake.tables[name] ?? []).then(resolve, reject)
    return query
  }
  const insert = (table: Table) => ({
    values: (values: Row | Row[]) => {
      const rows = [values].flat().map((row) => ({ id: EVENT_ID, status: 'pending', ...row }))
      for (const row of rows) fake.inserted.push({ table: getTableName(table), row })
      const done: Row = { returning: async () => rows, onConflictDoNothing: () => done }
      return done
    },
  })
  // An update or a delete: the rows it returns are the table's.
  const write = (table: Table) => {
    const done: Row = { returning: async () => fake.tables[getTableName(table)] ?? [] }
    done.set = () => done
    done.where = (condition: never) => {
      const { params } = new PgDialect().sqlToQuery(condition)
      fake.params.push({ table: getTableName(table), params })
      return done
    }
    return done
  }
  const findFirst = async (): Promise<unknown> => fake.tables.users?.[0]
  return {
    db: {
      query: { users: { findFirst } },
      select: () => ({ from }),
      insert,
      update: write,
      delete: write,
    },
  }
})
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('next/headers', () => ({
  cookies: () => Promise.reject(new Error('cookies read')),
  headers: () => Promise.reject(new Error('headers read')),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: unknown) => fake.tasks.push(task),
}))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn(async () => ({ success: true })) },
}))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: vi.fn(),
  getKnownViewerTimeZone: vi.fn(),
}))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      fake.calls.push(options)
      const parts = fake.plan.shift()
      if (parts === undefined) throw new Error('no model call planned')
      return { stream: convertArrayToReadableStream(parts as ModelPart[]) }
    },
  })
  return { MODEL_TIERS: { sonnet: { tier: 'sonnet', model, multiplier: 1, label: 'Sonnet' } } }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: vi.fn(),
  getChatTurnInFlight: vi.fn(),
}))
vi.mock('@/server/queries/conversation-expiry', () => ({
  bumpConversationExpiryForUser: vi.fn(async () => undefined),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn(),
  storeChargedReply: vi.fn(async () => undefined),
}))
vi.mock('@/server/queries/chat-turns', () => ({
  readReplayHistory: vi.fn(),
  readResentTurn: vi.fn(),
  storeUserTurn: vi.fn(),
}))
// The Google sync a week read starts is not a part of the turn.
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead: vi.fn() }))
// Every tool in one turn, the ones the advisor's list leaves out included.
vi.mock('@/lib/chat/modes/advisor-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat/modes/advisor-core')>()
  const { CHAT_TOOL_NAMES } = await import('@/lib/chat/tool-definitions')
  return { ...actual, toolNamesFor: () => CHAT_TOOL_NAMES }
})

import { auth } from '@/auth'
import { POST } from '@/app/api/chat/route'
import { CHAT_TOOL_NAMES } from '@/lib/chat/tools'
import { logger } from '@/lib/logger'
import { ratelimit } from '@/lib/redis'
import { runChatTurn, type ChatTurn } from '@/server/chat-turn'
import { readTurnEvents, type TurnEvent } from '@/server/chat-turn-answer'
import type { RunningTurn, StreamPart } from '@/server/chat-turn-run'
import { acquireChatTurnLock, getChatTurnInFlight } from '@/server/chat-turn-lock'
import { readReplayHistory, readResentTurn, storeUserTurn } from '@/server/queries/chat-turns'
import { getTokenBalance, storeChargedReply } from '@/server/queries/tokens'
import { getViewerTimeZone } from '@/server/viewer-zone'

const OWNER = 'owner-1'
const CHAT_ID = '123e4567-e89b-42d3-a456-426614174000'
const OTHER_CHAT_ID = '223e4567-e89b-42d3-a456-426614174000'
const EVENT_ID = '6c1f9d2a-8b3e-4f5a-9d7c-1e2b3c4d5e6f'
const MEASURE_ID = '7d1c2b4e-1111-4222-8333-444455556666'
const TEMPLATE_ID = '8d1c2b4e-1111-4222-8333-444455556666'
const START = new Date('2031-01-07T09:00:00Z')
const ZONE = 'Asia/Tokyo'
const STEP_CHARGE = 1200
const USAGE = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 200, text: 200, reasoning: 0 },
}
const TOOL_CALLS = { unified: 'tool-calls', raw: 'tool_use' }
const STOP = { unified: 'stop', raw: 'end_turn' }

const say = (text: string, finishReason: object = STOP): unknown[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: text },
  { type: 'text-end', id: 't1' },
  { type: 'finish', finishReason, usage: USAGE },
]
const callTools = (calls: ReadonlyArray<readonly [string, unknown]>): unknown[] => [
  { type: 'stream-start', warnings: [] },
  ...calls.map(([toolName, input], index) => ({
    type: 'tool-call',
    toolCallId: `c${index}`,
    toolName,
    input: JSON.stringify(input),
  })),
  { type: 'finish', finishReason: TOOL_CALLS, usage: USAGE },
]

const release = vi.fn(async () => undefined)

function turnOf(extra: Partial<ChatTurn> = {}, words = 'Plan my week'): ChatTurn {
  return {
    userId: OWNER,
    request: { messages: [{ role: 'user', content: words }], conversationId: CHAT_ID },
    requestStartedAt: Date.now(),
    readTimeZone: async () => ZONE,
    ...extra,
  }
}

async function started(turn: ChatTurn = turnOf()): Promise<RunningTurn> {
  const outcome = await runChatTurn(turn)
  if (outcome.kind !== 'running') throw new Error(`the turn is ${outcome.kind}`)
  return outcome.turn
}

async function eventsOf(turn: RunningTurn): Promise<TurnEvent[]> {
  const events: TurnEvent[] = []
  for await (const event of readTurnEvents(turn) as unknown as AsyncIterable<TurnEvent>) {
    events.push(event)
  }
  await Promise.all(fake.tasks)
  return events
}

beforeEach(() => {
  vi.clearAllMocks()
  fake.plan.length = fake.calls.length = fake.tasks.length = 0
  fake.inserted.length = fake.params.length = 0
  fake.tables = {
    users: [{ id: OWNER, massUnit: 'kg', distanceUnit: 'km', calendarPrefs: null }],
    conversations: [{ model: 'sonnet', sessionEventId: null }],
    events: [
      {
        id: EVENT_ID,
        userId: OWNER,
        title: 'Standup',
        startAt: START,
        endAt: new Date('2031-01-07T09:15:00Z'),
        allDay: false,
        status: 'pending',
        fixed: false,
        details: [],
        createdAt: START,
      },
    ],
    measures: [{ id: MEASURE_ID, name: 'Weight', dimension: 'mass', freeUnit: null }],
    user_gear: [{ id: 'g1', name: 'Rowing machine', seriesId: null }],
    event_templates: [
      {
        id: TEMPLATE_ID,
        name: 'Leg day',
        title: 'Legs',
        durationMinutes: 45,
        details: [],
        needs: [],
      },
    ],
  }
  vi.mocked(auth).mockImplementation((() => Promise.reject(new Error('auth() read'))) as never)
  vi.mocked(getViewerTimeZone).mockRejectedValue(new Error('session zone read'))
  vi.mocked(acquireChatTurnLock).mockResolvedValue({ status: 'held', release } as never)
  vi.mocked(getTokenBalance).mockResolvedValue(100)
  vi.mocked(readReplayHistory).mockResolvedValue([
    { role: 'user', content: 'Plan my week' },
  ] as never)
  vi.mocked(readResentTurn).mockResolvedValue('unstored')
  vi.mocked(storeUserTurn).mockResolvedValue(true)
})

const DAY = { date: '2031-01-08', start: '09:00', end: '10:00' }
const STANDUP = { expectedTitle: 'Standup', expectedStart: '2031-01-07 18:00' }
const SERIES_ID = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f'
const STANDUP_SERIES = {
  id: SERIES_ID,
  title: 'Standup',
  freq: 'weekly',
  weekdays: [2],
  startMinutes: 1080,
  durationMin: 30,
  timeZone: 'UTC',
  until: null,
  tracked: false,
  weeklyTarget: null,
  fixed: false,
  slots: [],
  dayVariants: [],
  mergedIntoId: null,
}
/** The reads come first: the week's answer gives the event the ref the next step names. */
const READS: ReadonlyArray<readonly [string, unknown]> = [
  ['getWeekSchedule', { weekStart: '2031-01-07' }],
  ['getHabits', {}],
  ['getGoals', {}],
  ['getTemplates', {}],
  ['getGear', {}],
]
const CARDS_AND_WRITES: ReadonlyArray<readonly [string, unknown]> = [
  ['showWeekCalendar', { events: [] }],
  ['showScheduleSuggestion', { slots: [] }],
  ['showLifeBalance', { categories: [] }],
  ['proposeMeasureEntry', { measureId: MEASURE_ID, value: 80, unit: 'kg' }],
  ['proposeAction', { entityId: 'e1', operation: 'delete', ...STANDUP }],
  [
    'proposeChanges',
    { delete: [{ ref: 'e1', title: STANDUP.expectedTitle, start: STANDUP.expectedStart }] },
  ],
  [
    'proposeSeriesChanges',
    { changes: [{ ref: 's1', expectedTitle: STANDUP.expectedTitle, start: '06:30' }] },
  ],
  ['proposeEvent', { title: 'Legs', ...DAY, templateId: TEMPLATE_ID }],
  [
    'proposeHabit',
    { title: 'Read', date: DAY.date, sessions: [{ day: 'Wed', start: '09:00', minutes: 30 }] },
  ],
  ['createEvent', { title: 'Swim' }],
  ['createEvents', { events: [{ title: 'Run' }] }],
  ['updateEvent', { id: 'e1', ...STANDUP, location: 'Room 2' }],
  ['deleteEvent', { id: 'e1', ...STANDUP }],
]

describe('a turn for a caller with no session', () => {
  // A card's line allows one change, so the two direct writes take a turn each.
  it.each([
    ['updateEvent', 'deleteEvent'],
    ['deleteEvent', 'updateEvent'],
  ])('runs every tool as the person it was given, %s for its change', async (_name, other) => {
    // The week read first gives the standup's series its ref, s1.
    fake.tables.events![0] = { ...fake.tables.events![0], seriesId: SERIES_ID }
    fake.tables.event_series = [STANDUP_SERIES]
    const calls = CARDS_AND_WRITES.filter(([name]) => name !== other)
    fake.plan.push(callTools(READS), callTools(calls), say('Done.'))
    const events = await eventsOf(await started(turnOf({}, '[CONFIRM] Change the standup')))

    const outputs = Object.fromEntries(
      events.flatMap((event) => (event.type === 'tool' ? [[event.toolName, event.output]] : [])),
    )
    expect(Object.keys(outputs).sort()).toEqual(
      CHAT_TOOL_NAMES.filter((name) => name !== other).sort(),
    )
    const refused = Object.entries(outputs).filter(([, output]) =>
      Object.hasOwn(output as object, 'error'),
    )
    expect(refused).toEqual([])
    expect(outputs.getHabits).toEqual([])
    expect(outputs.getGoals).toMatchObject({ goals: [] })
    expect(JSON.stringify(outputs.getTemplates)).toContain('Leg day')
    expect(JSON.stringify(outputs.getGear)).toContain('Rowing machine')
    expect(JSON.stringify(outputs.getWeekSchedule)).toContain('2031-01-07 18:00')
    expect(outputs.proposeMeasureEntry).toMatchObject({ measureName: 'Weight' })
    expect(outputs.getWeekSchedule).toMatchObject({ series: [{ ref: 's1', title: 'Standup' }] })
    expect(outputs.proposeSeriesChanges).toMatchObject({
      cards: [{ seriesId: SERIES_ID, lines: ['Start: 18:00 → 06:30'] }],
    })
    expect(outputs.proposeEvent).toMatchObject({ title: 'Legs' })
    expect(outputs.proposeHabit).toMatchObject({ title: 'Read' })
    expect(outputs.createEvent).toMatchObject({ data: { title: 'Swim' } })
    expect(outputs.createEvents).toMatchObject({ data: [{ title: 'Run' }] })
    const made = fake.inserted.filter(({ table }) => table === 'events')
    expect(made.map(({ row }) => [row.userId, row.title])).toEqual([
      [OWNER, 'Swim'],
      [OWNER, 'Run'],
    ])
    for (const table of [
      'events',
      'event_series',
      'measures',
      'user_gear',
      'event_templates',
      'goals',
    ]) {
      const reads = fake.params.filter((read) => read.table === table)
      expect(reads.length, table).toBeGreaterThan(0)
      expect(
        reads.every(({ params }) => params.includes(OWNER)),
        table,
      ).toBe(true)
    }
    expect(auth).not.toHaveBeenCalled()
    expect(getViewerTimeZone).not.toHaveBeenCalled()
    expect(events.at(-1)).toEqual({ type: 'end', how: 'done' })
  })

  it('runs the walk-through of its own session, with both its cards', async () => {
    const items = ['Squat', 'Jog'].map((name) => ({
      id: name.toLowerCase(),
      name,
      dose: { kind: 'duration', minutes: 20 },
      cues: [],
    }))
    const plan = { routes: [{ id: 'main', name: 'Main', items }] }
    fake.tables.conversations = [{ model: 'sonnet', sessionEventId: EVENT_ID }]
    fake.tables.events![0] = {
      ...fake.tables.events![0],
      seriesId: null,
      checkInId: null,
      details: [{ id: 'ex', kind: 'exercise', plan, shared: false }],
    }
    fake.plan.push(
      callTools([
        ['proposeCheckIn', { items: ['i1', 'i2'].map((item) => ({ item, status: 'done' })) }],
        ['proposePlanChange', { order: ['i2', 'i1'] }],
      ]),
    )
    const events = await eventsOf(await started())

    expect(events).toMatchObject([
      { type: 'tool', toolName: 'proposeCheckIn', output: { eventId: EVENT_ID } },
      { type: 'tool', toolName: 'proposePlanChange', output: { eventId: EVENT_ID } },
      { type: 'end', how: 'done' },
    ])
    const [asked] = fake.calls as Array<{ prompt: unknown }>
    expect(JSON.stringify(asked!.prompt)).toContain('Squat')
    const reads = fake.params.filter(({ table }) => table === 'events')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every(({ params }) => params.includes(OWNER))).toBe(true)
    expect(auth).not.toHaveBeenCalled()
    expect(storeChargedReply).toHaveBeenCalledTimes(1)
  })

  it('runs a Retry, which reads what its person saved since the question', async () => {
    const asked = new Date('2031-01-06T09:00:00Z')
    vi.mocked(readResentTurn).mockResolvedValue('stored')
    vi.mocked(readReplayHistory).mockResolvedValue([
      { role: 'user', content: 'Plan my week', createdAt: asked },
    ] as never)
    const swim = { title: 'Swim', date: '2031-01-08', start: '09:00', end: '10:00' }
    fake.plan.push(callTools([['proposeEvent', swim]]))
    const { request } = turnOf()
    const events = await eventsOf(
      await started(turnOf({ request: { ...request, trigger: 'regenerate-message' } })),
    )

    expect(events).toMatchObject([
      { type: 'tool', toolName: 'proposeEvent', output: { title: 'Swim' } },
      { type: 'end', how: 'done' },
    ])
    const prompt = JSON.stringify((fake.calls[0] as { prompt: unknown }).prompt)
    expect(prompt).toContain('This is a second try at the newest message')
    // Every read of what was saved since the question names the person.
    const since = fake.params.filter(({ params }) => params.includes(asked.toISOString()))
    expect(new Set(since.map(({ table }) => table))).toEqual(
      new Set(['events', 'event_series', 'measure_entries']),
    )
    expect(since.every(({ params }) => params.includes(OWNER))).toBe(true)
    expect(storeUserTurn).not.toHaveBeenCalled()
    expect(auth).not.toHaveBeenCalled()
    expect(storeChargedReply).toHaveBeenCalledTimes(1)
  })

  it('stores, charges and asks the model the same as the website does', async () => {
    fake.plan.push(say('Done.'))
    await eventsOf(await started())
    const mine = {
      charge: vi
        .mocked(storeChargedReply)
        .mock.calls.map(([id, total, { content }]) => [id, total, content]),
      user: vi.mocked(storeUserTurn).mock.calls,
    }
    expect(mine.charge).toEqual([[OWNER, STEP_CHARGE, 'Done.']])
    const [asked] = fake.calls as Array<{ prompt: unknown; tools: unknown }>

    vi.mocked(storeChargedReply).mockClear()
    const user = [...mine.user]
    vi.mocked(storeUserTurn).mockClear()
    vi.mocked(auth).mockImplementation((async () => ({ user: { id: OWNER } })) as never)
    vi.mocked(getViewerTimeZone).mockResolvedValue(ZONE)
    fake.plan.push(say('Done.'))
    const response = await POST(
      new NextRequest('http://localhost/api/chat', {
        method: 'POST',
        body: JSON.stringify(turnOf().request),
      }),
    )
    await response.text()
    await Promise.all(fake.tasks)
    expect(
      vi
        .mocked(storeChargedReply)
        .mock.calls.map(([id, total, { content }]) => [id, total, content]),
    ).toEqual(mine.charge)
    expect(vi.mocked(storeUserTurn).mock.calls).toEqual(user)
    const site = fake.calls[1] as { prompt: unknown; tools: unknown }
    expect(site.tools).toEqual(asked!.tools)
    expect(site.prompt).toEqual(asked!.prompt)
  })

  it('runs on and is stored once when its reader leaves', async () => {
    fake.plan.push(say('Done.'))
    await readTurnEvents(await started()).cancel()
    await Promise.all(fake.tasks)
    expect(storeChargedReply).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('a turn that does not run', () => {
  const session = [{ model: 'sonnet', sessionEventId: EVENT_ID }]
  it.each<[string, () => unknown, Partial<ChatTurn>, object]>([
    ['no such person', () => (fake.tables.users = []), {}, { kind: 'no_user' }],
    ['no such chat', () => (fake.tables.conversations = []), {}, { kind: 'not_found' }],
    [
      'a walk-through',
      () => (fake.tables.conversations = session),
      { refuseWalkThrough: true },
      { kind: 'walk_through' },
    ],
    [
      'a turn in flight',
      () => {
        vi.mocked(acquireChatTurnLock).mockResolvedValue({ status: 'busy' })
        vi.mocked(getChatTurnInFlight).mockResolvedValue(OTHER_CHAT_ID)
      },
      {},
      { kind: 'busy', inFlight: OTHER_CHAT_ID },
    ],
    [
      'no lock',
      () => vi.mocked(acquireChatTurnLock).mockResolvedValue({ status: 'unavailable' }),
      {},
      { kind: 'unavailable' },
    ],
    [
      'no tokens',
      () => vi.mocked(getTokenBalance).mockResolvedValue(0),
      {},
      { kind: 'out_of_tokens' },
    ],
    [
      'a repeat',
      () => vi.mocked(storeUserTurn).mockResolvedValue(false),
      {},
      { kind: 'already_stored' },
    ],
    [
      'a retry of an answered one',
      () => vi.mocked(readResentTurn).mockResolvedValue('answered'),
      { request: { ...turnOf().request, trigger: 'regenerate-message' } },
      { kind: 'already_answered' },
    ],
  ])('%s: calls no model and charges nothing', async (_name, arrange, extra, outcome) => {
    arrange()
    expect(await runChatTurn(turnOf(extra))).toEqual(outcome)
    expect(fake.calls).toEqual([])
    expect(storeChargedReply).not.toHaveBeenCalled()
  })

  it('a card line is recorded, with no model call', async () => {
    vi.mocked(readReplayHistory).mockResolvedValue([
      { role: 'assistant', content: 'Here is a plan.' },
    ] as never)
    expect(await runChatTurn(turnOf({}, '[DENY]'))).toEqual({
      kind: 'recorded',
    })
    expect(storeUserTurn).toHaveBeenCalledTimes(1)
    expect(fake.calls).toEqual([])
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('readTurnEvents', () => {
  const ended = vi.fn(async () => undefined)
  const fromParts = (parts: readonly object[]): RunningTurn => ({
    read: () => convertArrayToReadableStream([...parts] as StreamPart[]),
    endedOrWaitOver: ended,
  })
  const finish = (finishReason: string): object => ({ type: 'finish', finishReason })
  const text = { type: 'text-delta', id: 't', text: 'Hi' }
  const wrote = {
    type: 'tool-result',
    toolCallId: 'c',
    toolName: 'deleteEvent',
    input: {},
    output: { data: {} },
  }

  it.each<[string, readonly object[], string]>([
    ['an answer', [text, finish('stop')], 'done'],
    [
      'a write and then nothing said',
      [wrote, { type: 'start-step' }, finish('stop')],
      'stopped_early',
    ],
    ['a refusal', [text, finish('content-filter')], 'refused'],
    ['a lost connection', [text, finish('interrupted')], 'cut_off'],
    ['the deadline', [text, { type: 'abort' }], 'cut_off'],
    [
      'an error, whatever follows it',
      [text, { type: 'error', error: new Error('x') }, text, finish('stop')],
      'failed',
    ],
    ['a finish on an error', [text, finish('error')], 'failed'],
    ['nothing said', [finish('stop')], 'failed'],
    ['a reply cut by its cap', [text, finish('length')], 'failed'],
    ['a stream that closes early', [text], 'failed'],
  ])('%s ends once, as the last event', async (_name, parts, how) => {
    ended.mockClear()
    const events = await eventsOf(fromParts(parts))
    expect(events.filter(({ type }) => type === 'end')).toEqual([{ type: 'end', how }])
    expect(events.at(-1)).toEqual({ type: 'end', how })
    expect(events.filter(({ type }) => type === 'text').length).toBeLessThanOrEqual(1)
    expect(ended).toHaveBeenCalledTimes(parts.length === 1 && parts[0] === text ? 0 : 1)
  })
})

it('uses the limiter only for its own creates: the caller ran the turn’s', async () => {
  fake.plan.push(say('Done.'))
  await eventsOf(await started())
  expect(ratelimit.limit).not.toHaveBeenCalled()
  expect(logger.error).not.toHaveBeenCalled()
})
