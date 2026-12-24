import { describe, it, expect, vi, beforeEach } from 'vitest'

// The fixed-event guard reached the way the model reaches it: through the
// registry's own `updateEvent` / `deleteEvent` tools. The real chat-event-writes
// and the real core run here against a mocked database, so a regression that
// drops `{ unlessFixed: true }` (or wires a tool to the bulk actions that take
// `allowFixed`) shows in the statements, not only in the import graph
// (tools.test.ts holds that scan, and mocks the writes).

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockUpdateReturning }),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

const mockDeleteReturning = vi.hoisted(() => vi.fn())
const mockDeleteWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockDeleteReturning }),
)
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

const bulk = vi.hoisted(() => ({
  moveEvents: vi.fn(),
  deleteEvents: vi.fn(),
  updateSeriesOccurrences: vi.fn(),
  updateSeriesDay: vi.fn(),
  editEvents: vi.fn(),
}))

vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn().mockResolvedValue('ok') }))
// Loaded by the event core for a delete in the app (#1119), which nothing here makes.
vi.mock('@/server/generation', () => ({ refillHeldDays: vi.fn() }))
vi.mock('@/server/google-import/released-starts', () => ({ heldDaySeriesIds: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({
  resolveSharingFor: vi.fn(),
  getSharingDefaults: vi.fn(),
}))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: mockDelete },
}))
// The Retry guard is tools-retry.test.ts's concern; its reads need the whole schema.
vi.mock('@/server/chat-retry-guard', () => ({}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    fixed: 'events.fixed',
    startAt: 'events.startAt',
    allDay: 'events.allDay',
    details: 'events.details',
  },
  goals: {
    table: 'goals',
    doneEventId: 'goals.doneEventId',
    userId: 'goals.userId',
    archivedAt: 'goals.archivedAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn(),
  lt: vi.fn(),
  asc: vi.fn(),
  sql: vi.fn((strings: readonly string[], ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))
vi.mock('@/server/actions/event-bulk', () => bulk)
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEvents: vi.fn() }))
vi.mock('@/server/queries/cy-goals', () => ({ getCyGoals: vi.fn(), getCyMeasure: vi.fn() }))
vi.mock('@/server/queries/cy-templates', () => ({
  getCyTemplates: vi.fn(),
  applyCyTemplate: vi.fn(),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/server/google-import/runs', () => ({ syncIfStale: vi.fn() }))

import { buildChatTools, type ChatToolSet } from '@/lib/chat/tools'
import { createTurnRefs } from '@/lib/chat/turn-refs'

const USER = 'user-robin'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'
// The event's ref in the turn's table (cybond-specs#52): the model names it by this.
const EVENT_REF = 'e1'
const REQUEST_STARTED_MS = Date.parse('2026-06-03T12:00:00Z')
// The writes run only in a request whose latest user turn is an older card's
// [CONFIRM] line; these suites test what happens once that gate is open.
const CONFIRM = { legacyConfirm: true, confirmed: [] }
const REFUSAL = 'That event is fixed; you can change it yourself.'
// cybond-specs#51: each call names its target, which the tool reads before the write.
const TARGET = { expectedTitle: 'Run', expectedStart: '2026-01-05 18:00' }

const OWNED = {
  op: 'and',
  args: [
    { op: 'eq', col: 'events.id', val: EVENT_ID },
    { op: 'eq', col: 'events.userId', val: USER },
  ],
}
const NOT_FIXED = { op: 'eq', col: 'events.fixed', val: false }

type ToolExecute = (params: unknown, options: unknown) => Promise<unknown>

/** The tools for one request whose context showed the event as e1. */
function tools(): ChatToolSet {
  const refs = createTurnRefs()
  refs.events.refFor(EVENT_ID)
  return buildChatTools(USER, 'UTC', REQUEST_STARTED_MS, refs, CONFIRM)
}

function execute(all: ChatToolSet, name: keyof ChatToolSet, params: unknown): Promise<unknown> {
  return (all[name].execute as ToolExecute)(params, {})
}

function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    userId: USER,
    title: 'Run',
    startAt: new Date('2026-01-05T18:00:00.000Z'),
    endAt: new Date('2026-01-05T19:00:00.000Z'),
    allDay: false,
    fixed: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('Cy fixed-event guard through the tools registry', () => {
  it('updateEvent refuses a fixed event and never writes', async () => {
    mockSelectLimit.mockResolvedValueOnce([storedRow({ fixed: true })])
    const all = tools()

    const result = await execute(all, 'updateEvent', {
      id: EVENT_REF,
      ...TARGET,
      startAt: '2026-01-05T19:00:00.000Z',
      endAt: '2026-01-05T20:00:00.000Z',
    })

    expect(result).toEqual({ error: REFUSAL })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('updateEvent puts the fixed check in the UPDATE’s own WHERE, whatever args the model forges', async () => {
    // Both reads (the tool's target read, then the core's) saw the row not
    // fixed; the person fixed it before the UPDATE ran.
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockUpdateReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ id: EVENT_ID }])
    const all = tools()

    const result = await execute(all, 'updateEvent', {
      id: EVENT_REF,
      ...TARGET,
      title: 'Moved',
      fixed: false,
      allowFixed: true,
      unlessFixed: false,
    })

    expect(result).toEqual({ error: REFUSAL })
    expect(mockUpdateWhere).toHaveBeenCalledWith({ op: 'and', args: [OWNED, NOT_FIXED] })
    const written = mockUpdateSet.mock.calls[0]?.[0] as Readonly<Record<string, unknown>>
    for (const forged of ['fixed', 'allowFixed', 'unlessFixed']) {
      expect(written).not.toHaveProperty(forged)
    }
  })

  it('deleteEvent puts the fixed check in the DELETE’s own WHERE', async () => {
    // The target read saw the row not fixed; the person fixed it before the DELETE ran.
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    mockDeleteReturning.mockResolvedValueOnce([])
    mockSelectLimit.mockResolvedValueOnce([{ fixed: true }])
    const all = tools()

    const result = await execute(all, 'deleteEvent', {
      id: EVENT_REF,
      ...TARGET,
      allowFixed: true,
    })

    expect(result).toEqual({ error: REFUSAL })
    const [where] = mockDeleteWhere.mock.calls[0] as [{ args: unknown[] }]
    expect(JSON.stringify(where)).toContain(JSON.stringify(NOT_FIXED))
  })

  it('no tool call reaches a bulk event action', async () => {
    // Each target read passes, so both calls reach the core, which sees a fixed row.
    mockSelectLimit.mockResolvedValue([storedRow({ fixed: true })])
    const all = tools()

    mockDeleteReturning.mockResolvedValue([])
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    await execute(all, 'updateEvent', {
      id: EVENT_REF,
      ...TARGET,
      startAt: '2026-01-05T19:00:00.000Z',
      endAt: '2026-01-05T20:00:00.000Z',
    })
    mockSelectLimit.mockResolvedValueOnce([storedRow()])
    await execute(all, 'deleteEvent', { id: EVENT_REF, ...TARGET })

    for (const action of Object.values(bulk)) expect(action).not.toHaveBeenCalled()
  })
})
