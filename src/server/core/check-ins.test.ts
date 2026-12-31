import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The userId-parameter core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full save behaviour is pinned through the action wrapper in
// src/server/actions/day-reflection.test.ts; these cases pin the core's own
// contract.

const mockEventWhere = vi.hoisted(() => vi.fn())
const mockCheckInWhere = vi.hoisted(() => vi.fn())
const mockPrefsWhere = vi.hoisted(() => vi.fn())
const mockGoalWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())
/** The WHERE of a subquery on check_ins: built, never awaited, so it answers what it was given. */
const mockSubqueryWhere = vi.hoisted(() =>
  vi.fn((where: unknown) => ({ subquery: 'checkIns', where })),
)
/** The same for a subquery on goals. */
const mockGoalSubqueryWhere = vi.hoisted(() =>
  vi.fn((where: unknown) => ({ subquery: 'goals', where })),
)

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn())
const mockValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())

/** One transaction on neon-http: every statement's rows, in order. */
const mockBatch = vi.hoisted(() => vi.fn())

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// Their SQL is pinned in src/server/check-in-writes.test.ts: here each stands for itself.
vi.mock('@/server/check-in-writes', () => ({
  lockSeriesOfEvents: (userId: string, eventIds: readonly string[]) => ({
    op: 'lockSeriesOfEvents',
    userId,
    eventIds,
  }),
  lockEvents: (userId: string, eventIds: readonly string[], strength: string) => ({
    op: 'lockEvents',
    userId,
    eventIds,
    strength,
  }),
  currentSeriesId: (userId: string, eventId: string) => ({
    op: 'currentSeriesId',
    userId,
    eventId,
  }),
}))
vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, batch: mockBatch },
}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    fixed: 'events.fixed',
    tracked: 'events.tracked',
    status: 'events.status',
  },
  calendarPrefs: { userId: 'calendarPrefs.userId', ttlDays: 'calendarPrefs.ttlDays' },
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
  },
  goals: { id: 'goals.id', userId: 'goals.userId', doneEventId: 'goals.doneEventId' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lte: vi.fn((col: unknown, val: unknown) => ({ op: 'lte', col, val })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
  // A plain function, so a reset between tests leaves it in place.
  sql: Object.assign((_strings: TemplateStringsArray, ...values: unknown[]) => ({ values }), {
    raw: vi.fn((text: string) => ({ op: 'raw', text })),
  }),
}))

import { inArray, notExists } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { revalidatePath } from 'next/cache'
import { calendarPrefs, checkIns, events, goals } from '@/db/schema'
import { logger } from '@/lib/logger'
import { SESSION_CHECK_IN_ERROR } from '@/lib/day-check-in'
import {
  DAY_CHECK_IN_GONE_ERROR,
  CHECK_IN_WINDOW_DAYS,
  CHECK_IN_WINDOW_ERROR,
  COMPLETED_DIDNT_ERROR,
  FIXED_DIDNT_ERROR,
  GOAL_DONE_CHECK_IN_ERROR,
  saveDayCheckInChangesFor,
  saveDayCheckInFor,
} from '@/server/core/check-ins'

const USER_B = 'user-b'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const START = new Date('2026-12-07T14:00:00Z')
const END = new Date('2026-12-07T15:00:00Z')
const INPUT = { entries: [{ eventId: EVENT_ID, answer: 'did' }] }
/**
 * "This event holds no session check-in", as it must read inside every
 * unattended status UPDATE: tied to the row being updated, bound to the user.
 */
const NO_SESSION_CHECK_IN = {
  op: 'notExists',
  query: {
    subquery: 'checkIns',
    where: {
      op: 'and',
      args: [
        { op: 'eq', col: 'checkIns.eventId', val: 'events.id' },
        { op: 'eq', col: 'checkIns.userId', val: USER_B },
        { op: 'isNotNull', col: 'checkIns.routeId' },
      ],
    },
  },
}
/**
 * "No goal of this user's names this event as its done event", as it must
 * read inside an unattended status UPDATE that may not change a goal's state:
 * tied to the row being updated, bound to the user.
 */
const NOT_GOAL_DONE_EVENT = {
  op: 'notExists',
  query: {
    subquery: 'goals',
    where: {
      op: 'and',
      args: [
        { op: 'eq', col: 'goals.doneEventId', val: 'events.id' },
        { op: 'eq', col: 'goals.userId', val: USER_B },
      ],
    },
  },
}

beforeEach(() => {
  vi.resetAllMocks()
  mockBatch.mockImplementation(async (queries: unknown[]) => Promise.all(queries))
  mockOnConflict.mockReturnValue({ returning: mockReturning })
  mockValues.mockReturnValue({ onConflictDoUpdate: mockOnConflict })
  mockInsert.mockReturnValue({ values: mockValues })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  // A select of an id alone is the subquery of a NOT EXISTS; every other is a read.
  mockSelect.mockImplementation((fields: Record<string, unknown>) => {
    if (Object.keys(fields).join() !== 'id') return { from: mockFrom }
    if (fields.id === 'checkIns.id') return { from: () => ({ where: mockSubqueryWhere }) }
    return fields.id === 'goals.id'
      ? { from: () => ({ where: mockGoalSubqueryWhere }) }
      : { from: mockFrom }
  })
  mockFrom.mockImplementation((table: unknown) => {
    if (table === events) return { where: mockEventWhere }
    if (table === goals) return { where: mockGoalWhere }
    return table === calendarPrefs ? { where: mockPrefsWhere } : { where: mockCheckInWhere }
  })
  mockGoalWhere.mockResolvedValue([])
  mockEventWhere.mockResolvedValue([{ id: EVENT_ID, seriesId: null, startAt: START, endAt: END }])
  mockPrefsWhere.mockResolvedValue([])
  mockCheckInWhere.mockResolvedValue([])
  mockReturning.mockResolvedValue([{ id: 'c1' }])
  mockUpdateWhere.mockResolvedValue(undefined)
})

describe('saveDayCheckInFor', () => {
  it('takes identity from its argument: no session read, no limiter', async () => {
    expect(await saveDayCheckInFor(USER_B, INPUT)).toHaveProperty('data')
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('binds every read and write to the given user', async () => {
    await saveDayCheckInFor(USER_B, INPUT)
    expect(mockEventWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
      ],
    })
    expect(mockCheckInWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'checkIns.userId', val: USER_B },
        { op: 'inArray', col: 'checkIns.eventId', val: [EVENT_ID] },
        { op: 'isNotNull', col: 'checkIns.routeId' },
      ],
    })
    expect(mockInsert).toHaveBeenCalledWith(checkIns)
    expect(mockValues).toHaveBeenCalledWith([
      expect.objectContaining({ userId: USER_B, eventId: EVENT_ID, routeId: null }),
    ])
    const conflict = mockOnConflict.mock.calls[0]![0] as { setWhere: unknown }
    expect(conflict.setWhere).toEqual({
      op: 'and',
      args: [
        { op: 'eq', col: 'checkIns.userId', val: USER_B },
        { op: 'isNull', col: 'checkIns.routeId' },
      ],
    })
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
      ],
    })
  })

  it('sends the check-ins in one batch, after the locks on their series, then on the events', async () => {
    const written = Promise.resolve([{ id: 'c1' }])
    mockReturning.mockReturnValueOnce(written)

    await saveDayCheckInFor(USER_B, INPUT)

    expect(mockBatch).toHaveBeenCalledTimes(1)
    const [series, own, insert, ...rest] = mockBatch.mock.calls[0]![0] as unknown[]
    expect(series).toEqual({ op: 'lockSeriesOfEvents', userId: USER_B, eventIds: [EVENT_ID] })
    expect(own).toEqual({
      op: 'lockEvents',
      userId: USER_B,
      eventIds: [EVENT_ID],
      strength: 'key share',
    })
    expect(insert).toBe(written)
    expect(rest).toEqual([])
  })

  it('locks and writes its events in id order, whatever order the entries came in', async () => {
    const [low, middle, high] = [1, 2, 3].map((n) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`)
    const entries = [high, low, middle].map((eventId) => ({ eventId, answer: 'did' }))
    const sent = structuredClone(entries)
    const row = { startAt: new Date('2026-08-29T10:00:00.000Z'), endAt: null }
    mockEventWhere.mockResolvedValueOnce(entries.map(({ eventId }) => ({ id: eventId, ...row })))
    mockReturning.mockResolvedValueOnce([{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }])

    expect(await saveDayCheckInFor(USER_B, { entries })).toEqual({
      data: { savedAt: expect.any(String) },
    })

    const eventIds = [low, middle, high]
    const [[series, own], [status, write]] = mockBatch.mock.calls.map(
      ([statements]) => statements as unknown[],
    ) as [unknown[], unknown[]]
    expect(series).toEqual({ op: 'lockSeriesOfEvents', userId: USER_B, eventIds })
    expect(own).toEqual({ op: 'lockEvents', userId: USER_B, eventIds, strength: 'key share' })
    // The status UPDATE's own lock is a statement before it, never in its WHERE.
    expect(mockBatch).toHaveBeenCalledTimes(2)
    expect(status).toEqual({
      op: 'lockEvents',
      userId: USER_B,
      eventIds,
      strength: 'no key update',
    })
    expect(write).toBe(mockUpdateWhere.mock.results[0]!.value)
    expect(inArray).toHaveBeenLastCalledWith('events.id', eventIds)
    const [values] = mockValues.mock.calls[0] as [{ readonly eventId: string }[]]
    expect(values.map(({ eventId }) => eventId)).toEqual(eventIds)
    // The caller's own list keeps its order.
    expect(entries).toEqual(sent)
  })

  it('answers Event not found for another user’s event id, and writes nothing', async () => {
    // The read is bound to the caller, so someone else's event is no row at all.
    mockEventWhere.mockResolvedValue([])
    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: 'Event not found' })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('runs the strict parse itself: a userId in the input is refused before any read', async () => {
    const result = await saveDayCheckInFor(USER_B, { ...INPUT, userId: 'user-a' })
    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('never overwrites a session check-in', async () => {
    mockCheckInWhere.mockResolvedValue([{ eventId: EVENT_ID }])
    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: SESSION_CHECK_IN_ERROR })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('revalidates the pages that show check-ins after a save', async () => {
    await saveDayCheckInFor(USER_B, INPUT)
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('logs only the class name of a failure: a driver error carries the note it was writing', async () => {
    const failure = Object.assign(new Error('Failed query: insert ... params: a private note'), {
      name: 'DrizzleQueryError',
      params: [USER_B, EVENT_ID, 'a private note'],
    })
    mockReturning.mockRejectedValue(failure)

    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: 'Failed to save check-in' })

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'DrizzleQueryError' },
      'saveDayCheckIn failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('private note')
  })

  it('logs the driver error name of a drizzle-wrapped failure (#665)', async () => {
    mockReturning.mockRejectedValue(
      new DrizzleQueryError('select 1', [], new RangeError('driver failure')),
    )

    await saveDayCheckInFor(USER_B, INPUT)

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'RangeError' },
      'saveDayCheckIn failed',
    )
  })

  it('logs a thrown value that is no Error as unknown', async () => {
    mockReturning.mockRejectedValue('a private note')

    await saveDayCheckInFor(USER_B, INPUT)

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'unknown' },
      'saveDayCheckIn failed',
    )
  })
})

describe('saveDayCheckInFor with unattended (the MCP path)', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z')
  const MS_PER_DAY = 86_400_000
  const WINDOW = { unattended: true }
  const DIDNT = { entries: [{ eventId: EVENT_ID, answer: 'didnt' }] }
  const daysAgo = (days: number, offsetMs = 0): Date =>
    new Date(NOW.getTime() - days * MS_PER_DAY + offsetMs)

  /** The window as it must read inside the status UPDATE, for a given earliest end. */
  const insideWindow = (earliestEnd: Date): unknown => ({
    op: 'and',
    args: [
      { op: 'lte', col: 'events.startAt', val: NOW },
      {
        op: 'or',
        args: [
          { op: 'gte', col: 'events.endAt', val: earliestEnd },
          {
            op: 'and',
            args: [
              { op: 'isNull', col: 'events.endAt' },
              { op: 'gte', col: 'events.startAt', val: earliestEnd },
            ],
          },
        ],
      },
    ],
  })

  /** A `didnt` may not reopen a fixed event that is not tracked: the kind the TTL sweep acts on. */
  const KEEPS_FIXED = {
    op: 'or',
    args: [
      { op: 'eq', col: 'events.fixed', val: false },
      { op: 'eq', col: 'events.tracked', val: true },
    ],
  }

  interface Flags {
    readonly fixed: boolean
    readonly tracked: boolean
  }
  const PLAIN: Flags = { fixed: false, tracked: false }

  function event(startAt: Date, endAt: Date | null, flags: Flags = PLAIN): void {
    mockEventWhere.mockResolvedValue([{ id: EVENT_ID, seriesId: null, startAt, endAt, ...flags }])
  }

  function expectRefusedBeforeAnyWrite(result: unknown): void {
    expect(result).toEqual({ error: CHECK_IN_WINDOW_ERROR })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('the window is the day-rating edit window: 30 days', () => {
    expect(CHECK_IN_WINDOW_DAYS).toBe(30)
  })

  it('tells the model to send the person to the app, and names no time', () => {
    expect(CHECK_IN_WINDOW_ERROR).toMatch(/in the Cybond app/)
    expect(CHECK_IN_WINDOW_ERROR).not.toMatch(/\d/)
  })

  it.each(['did', 'didnt'])('refuses an event that has not started yet: %s', async (answer) => {
    event(new Date(NOW.getTime() + 1), new Date(NOW.getTime() + MS_PER_DAY))
    const result = await saveDayCheckInFor(
      USER_B,
      { entries: [{ eventId: EVENT_ID, answer }] },
      WINDOW,
    )
    expectRefusedBeforeAnyWrite(result)
  })

  it('allows an event that starts at this very instant', async () => {
    event(NOW, new Date(NOW.getTime() + MS_PER_DAY))
    expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
  })

  it('refuses an event that ended before the person’s TTL cutoff', async () => {
    mockPrefsWhere.mockResolvedValue([{ ttlDays: 7 }])
    event(daysAgo(8), daysAgo(7, -1))
    expectRefusedBeforeAnyWrite(await saveDayCheckInFor(USER_B, DIDNT, WINDOW))
    expect(mockPrefsWhere).toHaveBeenCalledWith({
      op: 'eq',
      col: 'calendarPrefs.userId',
      val: USER_B,
    })
  })

  it('allows an event that ended exactly at the TTL cutoff, with the cutoff in the UPDATE', async () => {
    mockPrefsWhere.mockResolvedValue([{ ttlDays: 7 }])
    event(daysAgo(8), daysAgo(7))
    expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        insideWindow(daysAgo(7)),
        NO_SESSION_CHECK_IN,
        KEEPS_FIXED,
        { op: 'ne', col: 'events.status', val: 'completed' },
        NOT_GOAL_DONE_EVENT,
      ],
    })
  })

  it.each([
    ['no prefs row', []],
    ['TTL off', [{ ttlDays: null }]],
    ['a TTL longer than the window', [{ ttlDays: 90 }]],
  ])('refuses an event that ended more than 30 days ago: %s', async (_what, prefs) => {
    mockPrefsWhere.mockResolvedValue(prefs)
    event(daysAgo(31), daysAgo(30, -1))
    expectRefusedBeforeAnyWrite(await saveDayCheckInFor(USER_B, DIDNT, WINDOW))
  })

  it('allows an event that ended exactly 30 days ago, with that bound in the UPDATE', async () => {
    event(daysAgo(31), daysAgo(30))
    expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
    expect(mockUpdateWhere).toHaveBeenCalledWith(
      expect.objectContaining({ args: expect.arrayContaining([insideWindow(daysAgo(30))]) }),
    )
  })

  it('reads an event with no end by its start', async () => {
    event(daysAgo(30), null)
    expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
    mockInsert.mockClear()
    mockUpdate.mockClear()
    vi.mocked(revalidatePath).mockClear()
    event(daysAgo(30, -1), null)
    expectRefusedBeforeAnyWrite(await saveDayCheckInFor(USER_B, DIDNT, WINDOW))
  })

  it('refuses the whole save when one of several events is outside the window', async () => {
    const OTHER = '8e2f1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
    mockEventWhere.mockResolvedValue([
      { id: EVENT_ID, seriesId: null, startAt: START, endAt: END },
      { id: OTHER, seriesId: null, startAt: daysAgo(400), endAt: daysAgo(400) },
    ])
    const result = await saveDayCheckInFor(
      USER_B,
      {
        entries: [
          { eventId: EVENT_ID, answer: 'did' },
          { eventId: OTHER, answer: 'didnt' },
        ],
      },
      WINDOW,
    )
    expectRefusedBeforeAnyWrite(result)
  })

  it('the status UPDATE carries the window itself: a row it did not write is the refusal', async () => {
    // The read saw the event inside the window; by the UPDATE it no longer was.
    mockUpdateReturning.mockResolvedValue([])
    const result = await saveDayCheckInFor(USER_B, DIDNT, WINDOW)
    expect(result).toEqual({ error: CHECK_IN_WINDOW_ERROR })
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        insideWindow(daysAgo(CHECK_IN_WINDOW_DAYS)),
        NO_SESSION_CHECK_IN,
        KEEPS_FIXED,
        { op: 'ne', col: 'events.status', val: 'completed' },
        NOT_GOAL_DONE_EVENT,
      ],
    })
    expect(mockUpdateReturning).toHaveBeenCalledTimes(1)
  })

  it('a did answer goes through the same conditional UPDATE', async () => {
    mockUpdateReturning.mockResolvedValue([])
    expect(await saveDayCheckInFor(USER_B, INPUT, WINDOW)).toEqual({ error: CHECK_IN_WINDOW_ERROR })
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
    // A did never hands an event to the sweep, so it carries the window and
    // the session check-in condition, and nothing else.
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        insideWindow(daysAgo(CHECK_IN_WINDOW_DAYS)),
        NO_SESSION_CHECK_IN,
        NOT_GOAL_DONE_EVENT,
      ],
    })
  })

  describe('the order of the writes', () => {
    const firstCall = (mock: { mock: { invocationCallOrder: number[] } }): number =>
      mock.mock.invocationCallOrder[0]!

    it('unattended: the status UPDATE runs first, and the answer is saved after it', async () => {
      expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
      expect(firstCall(mockUpdate)).toBeLessThan(firstCall(mockInsert))
    })

    it.each([
      ['did', INPUT],
      ['didnt', DIDNT],
    ])('unattended: a %s the UPDATE refused saves no answer', async (_answer, input) => {
      mockUpdateReturning.mockResolvedValue([])
      expect(await saveDayCheckInFor(USER_B, input, WINDOW)).toEqual({
        error: CHECK_IN_WINDOW_ERROR,
      })
      expect(mockInsert).not.toHaveBeenCalled()
    })

    it('unattended: a refused did stops the save before the didnt UPDATE', async () => {
      const OTHER = '8e2f1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
      mockEventWhere.mockResolvedValue([
        { id: EVENT_ID, seriesId: null, startAt: START, endAt: END, ...PLAIN },
        { id: OTHER, seriesId: null, startAt: START, endAt: END, ...PLAIN },
      ])
      mockUpdateReturning.mockResolvedValue([])
      const result = await saveDayCheckInFor(
        USER_B,
        {
          entries: [
            { eventId: EVENT_ID, answer: 'did' },
            { eventId: OTHER, answer: 'didnt' },
          ],
        },
        WINDOW,
      )
      expect(result).toEqual({ error: CHECK_IN_WINDOW_ERROR })
      expect(mockUpdateSet).toHaveBeenCalledTimes(1)
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
      expect(mockInsert).not.toHaveBeenCalled()
      // Part of a save of several may have been written, so the pages are refreshed.
      expect(revalidatePath).toHaveBeenCalled()
    })

    it('unattended: each event has its own UPDATE, in id order, and one refused stops the rest', async () => {
      const [low, middle, high] = [1, 2, 3].map((n) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`)
      const ids = [high, low, middle]
      mockEventWhere.mockResolvedValue(
        ids.map((id) => ({ id, seriesId: null, startAt: START, endAt: END, ...PLAIN })),
      )
      mockUpdateReturning.mockResolvedValueOnce([{ id: low }]).mockResolvedValueOnce([])

      expect(
        await saveDayCheckInFor(
          USER_B,
          { entries: ids.map((eventId) => ({ eventId, answer: 'did' })) },
          WINDOW,
        ),
      ).toEqual({ error: CHECK_IN_WINDOW_ERROR })

      const named = mockUpdateWhere.mock.calls.map(
        ([where]) => (where as { readonly args: readonly unknown[] }).args[1],
      )
      expect(named).toEqual(
        [low, middle].map((id) => ({ op: 'inArray', col: 'events.id', val: [id] })),
      )
      expect(mockBatch).not.toHaveBeenCalled()
      expect(mockInsert).not.toHaveBeenCalled()
    })

    it('unattended: an answer that was not saved after its status was is a failure', async () => {
      // A session check-in landed after the read: the upsert skips it.
      mockReturning.mockResolvedValue([])
      expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toEqual({
        error: 'Failed to save check-in',
      })
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
      expect(revalidatePath).toHaveBeenCalled()
    })

    it.each([
      ['did', INPUT, { unattended: true }],
      ['didnt', DIDNT, { unattended: true }],
      ['didnt that may reopen', DIDNT, { unattended: true, reopenCompleted: true }],
    ])(
      'unattended: a session check-in saved after the read stops a %s in the UPDATE',
      async (_answer, input, rules) => {
        // The guard's read saw no session check-in; by the UPDATE one was there.
        mockUpdateReturning.mockResolvedValue([])
        expect(await saveDayCheckInFor(USER_B, input, rules)).toEqual({
          error: CHECK_IN_WINDOW_ERROR,
        })
        const where = mockUpdateWhere.mock.calls[0]![0] as { args: unknown[] }
        expect(where.args).toContainEqual(NO_SESSION_CHECK_IN)
        expect(mockUpdateWhere).toHaveBeenCalledTimes(1)
        expect(mockInsert).not.toHaveBeenCalled()
      },
    )

    it('the app’s save builds no such condition: its status UPDATE is what it was', async () => {
      mockUpdateWhere.mockResolvedValue(undefined)
      expect(await saveDayCheckInFor(USER_B, DIDNT)).toHaveProperty('data')
      expect(notExists).not.toHaveBeenCalled()
      expect(mockSubqueryWhere).not.toHaveBeenCalled()
      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        ],
      })
    })

    it('the app’s save keeps its order: the answer first, then the status', async () => {
      mockUpdateWhere.mockResolvedValue(undefined)
      expect(await saveDayCheckInFor(USER_B, DIDNT)).toHaveProperty('data')
      expect(firstCall(mockInsert)).toBeLessThan(firstCall(mockUpdate))
    })

    it('the app’s save writes no status when the answer was not saved', async () => {
      mockReturning.mockResolvedValue([])
      expect(await saveDayCheckInFor(USER_B, DIDNT)).toEqual({ error: 'Failed to save check-in' })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })
  })

  describe('a didnt on a fixed event that is not tracked', () => {
    const FIXED_UNTRACKED: Flags = { fixed: true, tracked: false }

    it('is refused before anything is written', async () => {
      event(START, END, FIXED_UNTRACKED)
      const result = await saveDayCheckInFor(USER_B, DIDNT, WINDOW)
      expect(result).toEqual({ error: FIXED_DIDNT_ERROR })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('has its own sentence, which sends the person to the app and names no time', () => {
      expect(FIXED_DIDNT_ERROR).not.toBe(CHECK_IN_WINDOW_ERROR)
      expect(FIXED_DIDNT_ERROR).toMatch(/fixed/)
      expect(FIXED_DIDNT_ERROR).toMatch(/in the Cybond app/)
      expect(FIXED_DIDNT_ERROR).not.toMatch(/\d/)
    })

    it('refuses the whole save when one of several answers is such a didnt', async () => {
      const OTHER = '8e2f1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
      mockEventWhere.mockResolvedValue([
        { id: EVENT_ID, seriesId: null, startAt: START, endAt: END, ...PLAIN },
        { id: OTHER, seriesId: null, startAt: START, endAt: END, ...FIXED_UNTRACKED },
      ])
      const result = await saveDayCheckInFor(
        USER_B,
        {
          entries: [
            { eventId: EVENT_ID, answer: 'did' },
            { eventId: OTHER, answer: 'didnt' },
          ],
        },
        WINDOW,
      )
      expect(result).toEqual({ error: FIXED_DIDNT_ERROR })
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    it('an event outside the window answers the window refusal first', async () => {
      event(daysAgo(31), daysAgo(30, -1), FIXED_UNTRACKED)
      expectRefusedBeforeAnyWrite(await saveDayCheckInFor(USER_B, DIDNT, WINDOW))
    })

    it('a did on the same event is saved: it does not change the plan', async () => {
      event(START, END, FIXED_UNTRACKED)
      expect(await saveDayCheckInFor(USER_B, INPUT, WINDOW)).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
    })

    it.each<[string, Flags]>([
      ['a fixed habit occurrence, which the sweep never deletes', { fixed: true, tracked: true }],
      ['an event that is not fixed, as the person can in the app', PLAIN],
    ])('a didnt is saved for %s', async (_what, flags) => {
      event(START, END, flags)
      expect(await saveDayCheckInFor(USER_B, DIDNT, WINDOW)).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
    })

    it('the app’s save is what it was: the didnt is saved, with no fixed condition', async () => {
      mockUpdateWhere.mockResolvedValue(undefined)
      event(START, END, FIXED_UNTRACKED)
      expect(await saveDayCheckInFor(USER_B, DIDNT)).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        ],
      })
      expect(mockUpdateReturning).not.toHaveBeenCalled()
    })
  })

  it.each([undefined, {}, { unattended: false }])(
    'without it the app’s save is what it was: any age, no prefs read, no window (%o)',
    async (options) => {
      mockUpdateWhere.mockResolvedValue(undefined)
      event(new Date('2001-01-01T10:00:00Z'), new Date('2001-01-01T11:00:00Z'))
      const result =
        options === undefined
          ? await saveDayCheckInFor(USER_B, DIDNT)
          : await saveDayCheckInFor(USER_B, DIDNT, options)
      expect(result).toHaveProperty('data')
      expect(mockPrefsWhere).not.toHaveBeenCalled()
      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        ],
      })
      expect(mockUpdateReturning).not.toHaveBeenCalled()
    },
  )

  it('the app’s save still takes an event that has not started', async () => {
    mockUpdateWhere.mockResolvedValue(undefined)
    event(new Date(NOW.getTime() + MS_PER_DAY), null)
    expect(await saveDayCheckInFor(USER_B, DIDNT)).toHaveProperty('data')
  })
})

// The rule for a caller with no person at the screen: a `didnt` may not set a
// completed event back to pending unless the caller says it may
// (`reopenCompleted`, which the MCP tool passes only for a grant that holds
// cybond.write). A `did`, and a `didnt` on an event that is still pending,
// are saved either way.
describe('saveDayCheckInFor with unattended: a didnt on a completed event', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z')
  const UNATTENDED = { unattended: true }
  const MAY_REOPEN = { unattended: true, reopenCompleted: true }
  const DIDNT = { entries: [{ eventId: EVENT_ID, answer: 'didnt' }] }
  const DID_WITH_NOTE = { entries: [{ eventId: EVENT_ID, answer: 'did', note: 'Felt good' }] }
  const NOT_COMPLETED = { op: 'ne', col: 'events.status', val: 'completed' }

  function stored(status: 'pending' | 'completed', flags: Record<string, unknown> = {}): void {
    mockEventWhere.mockResolvedValue([
      {
        id: EVENT_ID,
        seriesId: null,
        startAt: START,
        endAt: END,
        fixed: false,
        tracked: false,
        status,
        ...flags,
      },
    ])
  }
  /**
   * The conditions of the last status UPDATE, after the owner, the ids, the
   * window and the session check-in condition, which is checked to be there.
   */
  function extraConditions(): unknown[] {
    const where = mockUpdateWhere.mock.calls.at(-1)![0] as { args: unknown[] }
    expect(where.args[3]).toEqual(NO_SESSION_CHECK_IN)
    // The last one keeps a goal's done event as it is: neither rule here lifts it.
    expect(where.args.at(-1)).toEqual(NOT_GOAL_DONE_EVENT)
    return where.args.slice(4, -1)
  }
  function expectNothingWritten(): void {
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is refused before anything is written: no status UPDATE is sent', async () => {
    stored('completed')

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: COMPLETED_DIDNT_ERROR,
    })
    expectNothingWritten()
  })

  it('has its own sentence, which names no scope and no time', () => {
    expect(COMPLETED_DIDNT_ERROR).toBe(
      'This event is marked as done, so it cannot be marked as not done from here.',
    )
  })

  it.each([
    { unattended: true, reopenCompleted: false },
    { unattended: true, reopenCompleted: 1 },
  ])('only exactly reopenCompleted: true lifts it (%o)', async (rules) => {
    stored('completed')

    expect(await saveDayCheckInFor(USER_B, DIDNT, rules as never)).toEqual({
      error: COMPLETED_DIDNT_ERROR,
    })
    expectNothingWritten()
  })

  it('refuses the whole save when one of several answers is such a didnt', async () => {
    const OTHER = '8e2f1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
    const row = { seriesId: null, startAt: START, endAt: END, fixed: false, tracked: false }
    mockEventWhere.mockResolvedValue([
      { ...row, id: EVENT_ID, status: 'pending' },
      { ...row, id: OTHER, status: 'completed' },
    ])

    const result = await saveDayCheckInFor(
      USER_B,
      {
        entries: [
          { eventId: EVENT_ID, answer: 'did' },
          { eventId: OTHER, answer: 'didnt' },
        ],
      },
      UNATTENDED,
    )

    expect(result).toEqual({ error: COMPLETED_DIDNT_ERROR })
    expectNothingWritten()
  })

  it('a didnt on a pending event is saved, and its UPDATE refuses a row completed since the read', async () => {
    stored('pending')

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
    expect(extraConditions()).toContainEqual(NOT_COMPLETED)
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })

  it('a row completed after the read stops the save in the UPDATE: no answer is written', async () => {
    stored('pending')
    mockUpdateReturning.mockResolvedValue([])

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: CHECK_IN_WINDOW_ERROR,
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it.each([
    ['the same answer saved again', INPUT],
    ['the note alone changed', DID_WITH_NOTE],
  ])('a did on a completed event is saved (%s)', async (_what, input) => {
    stored('completed')

    expect(await saveDayCheckInFor(USER_B, input, UNATTENDED)).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
    expect(extraConditions()).toEqual([])
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })

  it('a did on a pending event is saved', async () => {
    stored('pending')

    expect(await saveDayCheckInFor(USER_B, INPUT, UNATTENDED)).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
  })

  describe('with reopenCompleted', () => {
    it('the didnt is saved inside the window, with no status condition on its UPDATE', async () => {
      stored('completed')

      expect(await saveDayCheckInFor(USER_B, DIDNT, MAY_REOPEN)).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
      expect(extraConditions()).not.toContainEqual(NOT_COMPLETED)
      expect(extraConditions()).toHaveLength(1)
      expect(mockInsert).toHaveBeenCalledTimes(1)
    })

    it('the window still holds', async () => {
      mockEventWhere.mockResolvedValue([
        {
          id: EVENT_ID,
          seriesId: null,
          startAt: new Date('2026-10-01T14:00:00Z'),
          endAt: new Date('2026-10-01T15:00:00Z'),
          fixed: false,
          tracked: false,
          status: 'completed',
        },
      ])

      expect(await saveDayCheckInFor(USER_B, DIDNT, MAY_REOPEN)).toEqual({
        error: CHECK_IN_WINDOW_ERROR,
      })
      expectNothingWritten()
    })

    it('the fixed rule still holds', async () => {
      stored('completed', { fixed: true })

      expect(await saveDayCheckInFor(USER_B, DIDNT, MAY_REOPEN)).toEqual({
        error: FIXED_DIDNT_ERROR,
      })
      expectNothingWritten()
    })

    it('does nothing without unattended: the app’s save has no window to hold', async () => {
      mockUpdateWhere.mockResolvedValue(undefined)
      stored('completed')

      expect(await saveDayCheckInFor(USER_B, DIDNT, { reopenCompleted: true })).toHaveProperty(
        'data',
      )
      expect(mockPrefsWhere).not.toHaveBeenCalled()
    })
  })

  it('the fixed rule answers first for a completed event that is fixed and not tracked', async () => {
    stored('completed', { fixed: true })

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({ error: FIXED_DIDNT_ERROR })
    expectNothingWritten()
  })

  it('answers before the session check-in guard, which is not read', async () => {
    stored('completed')
    mockCheckInWhere.mockResolvedValue([{ eventId: EVENT_ID }])

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: COMPLETED_DIDNT_ERROR,
    })
    expect(mockCheckInWhere).not.toHaveBeenCalled()
  })

  it.each([undefined, {}, { unattended: false }])(
    'the app’s save is what it was: a person can mark a completed event as not done (%o)',
    async (options) => {
      mockUpdateWhere.mockResolvedValue(undefined)
      stored('completed')

      const result =
        options === undefined
          ? await saveDayCheckInFor(USER_B, DIDNT)
          : await saveDayCheckInFor(USER_B, DIDNT, options)

      expect(result).toHaveProperty('data')
      expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
      expect(mockUpdateWhere).toHaveBeenCalledWith({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        ],
      })
    },
  )
})

// The app's save writes the answer, then the status, with no transaction: a
// saved `did` can sit under a status that is still `pending`. The completed
// rule therefore reads the saved answer too, and the upsert carries it.
describe('saveDayCheckInFor with unattended: a didnt over a saved did answer', () => {
  const NOW = new Date('2026-12-09T12:00:00.000Z')
  const OTHER = '8e2f1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
  const UNATTENDED = { unattended: true }
  const MAY_REOPEN = { unattended: true, reopenCompleted: true }
  const DIDNT = { entries: [{ eventId: EVENT_ID, answer: 'didnt' }] }
  const SAVED_DID = [{ itemId: '__event__', status: 'done', note: 'Felt good' }]
  const SAVED_DIDNT = [{ itemId: '__event__', status: 'skipped' }]
  const PENDING = { seriesId: null, startAt: START, endAt: END, fixed: false, tracked: false }
  /** A `didnt` never replaces a saved `did`, as it must read inside the upsert. */
  const KEEPS_SAVED_DID = {
    op: 'raw',
    text: `("check_ins"."results" -> 0 ->> 'status' = 'skipped' or excluded.results -> 0 ->> 'status' <> 'skipped')`,
  }
  const OWN_DAY_ROW = [
    { op: 'eq', col: 'checkIns.userId', val: USER_B },
    { op: 'isNull', col: 'checkIns.routeId' },
  ]
  /** The read of the saved whole-event answers of `ids`, bound to the user. */
  const savedAnswersOf = (ids: readonly string[]): unknown => ({
    op: 'and',
    args: [
      { op: 'eq', col: 'checkIns.userId', val: USER_B },
      { op: 'inArray', col: 'checkIns.eventId', val: ids },
      { op: 'isNull', col: 'checkIns.routeId' },
    ],
  })

  /** The event is pending; its saved whole-event answer is `results`, or there is none. */
  function saved(results: unknown): void {
    mockEventWhere.mockResolvedValue([{ ...PENDING, id: EVENT_ID, status: 'pending' }])
    mockCheckInWhere.mockResolvedValueOnce(results === null ? [] : [{ eventId: EVENT_ID, results }])
  }
  function expectNothingWritten(): void {
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is refused as a completed event is, before anything is written', async () => {
    saved(SAVED_DID)

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: COMPLETED_DIDNT_ERROR,
    })
    expectNothingWritten()
    expect(mockCheckInWhere).toHaveBeenNthCalledWith(1, savedAnswersOf([EVENT_ID]))
    // The session check-in guard comes after it, and is not read.
    expect(mockCheckInWhere).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a saved didnt', SAVED_DIDNT],
    ['no saved answer', null],
  ])('a didnt over %s is saved', async (_what, results) => {
    saved(results)

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toHaveProperty('data')
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
    expect(mockInsert).toHaveBeenCalledTimes(1)
  })

  it('a saved answer with no result in it is refused: it cannot be read as a didnt', async () => {
    saved([])

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: COMPLETED_DIDNT_ERROR,
    })
    expectNothingWritten()
  })

  it('the upsert carries the rule itself: a did saved after the read is not replaced', async () => {
    saved(null)
    // The app saved a `did` after the read: the upsert skips that row.
    mockReturning.mockResolvedValue([])

    expect(await saveDayCheckInFor(USER_B, DIDNT, UNATTENDED)).toEqual({
      error: 'Failed to save check-in',
    })
    expect(mockOnConflict).toHaveBeenCalledWith(
      expect.objectContaining({ setWhere: { op: 'and', args: [...OWN_DAY_ROW, KEEPS_SAVED_DID] } }),
    )
  })

  it('reads the saved answers of the didnt entries alone', async () => {
    mockEventWhere.mockResolvedValue([
      { ...PENDING, id: EVENT_ID, status: 'completed' },
      { ...PENDING, id: OTHER, status: 'pending' },
    ])
    mockUpdateReturning.mockResolvedValue([{ id: 'one row per UPDATE' }])
    mockReturning.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }])

    const result = await saveDayCheckInFor(
      USER_B,
      {
        entries: [
          { eventId: EVENT_ID, answer: 'did' },
          { eventId: OTHER, answer: 'didnt' },
        ],
      },
      UNATTENDED,
    )

    expect(result).toHaveProperty('data')
    expect(mockCheckInWhere).toHaveBeenNthCalledWith(1, savedAnswersOf([OTHER]))
  })

  it('a did reads no saved answer: it takes nothing down', async () => {
    mockEventWhere.mockResolvedValue([{ ...PENDING, id: EVENT_ID, status: 'pending' }])

    expect(await saveDayCheckInFor(USER_B, INPUT, UNATTENDED)).toHaveProperty('data')
    // The session check-in guard's read, and no other.
    expect(mockCheckInWhere).toHaveBeenCalledTimes(1)
    expect(mockCheckInWhere).not.toHaveBeenCalledWith(savedAnswersOf([EVENT_ID]))
  })

  it('with reopenCompleted the didnt is saved: no read of the answer, no condition in the upsert', async () => {
    mockEventWhere.mockResolvedValue([{ ...PENDING, id: EVENT_ID, status: 'pending' }])
    // Were the saved answer read, this would be it.
    mockCheckInWhere.mockResolvedValueOnce([])

    expect(await saveDayCheckInFor(USER_B, DIDNT, MAY_REOPEN)).toHaveProperty('data')
    expect(mockCheckInWhere).toHaveBeenCalledTimes(1)
    expect(mockCheckInWhere).not.toHaveBeenCalledWith(savedAnswersOf([EVENT_ID]))
    expect(mockOnConflict).toHaveBeenCalledWith(
      expect.objectContaining({ setWhere: { op: 'and', args: OWN_DAY_ROW } }),
    )
  })

  it.each([undefined, {}, { unattended: false }])(
    'the app’s save is what it was: a person can answer didnt over their own did (%o)',
    async (options) => {
      mockUpdateWhere.mockResolvedValue(undefined)
      mockEventWhere.mockResolvedValue([{ ...PENDING, id: EVENT_ID, status: 'pending' }])

      const result =
        options === undefined
          ? await saveDayCheckInFor(USER_B, DIDNT)
          : await saveDayCheckInFor(USER_B, DIDNT, options)

      expect(result).toHaveProperty('data')
      expect(mockCheckInWhere).toHaveBeenCalledTimes(1)
      expect(mockCheckInWhere).not.toHaveBeenCalledWith(savedAnswersOf([EVENT_ID]))
      expect(mockOnConflict).toHaveBeenCalledWith(
        expect.objectContaining({ setWhere: { op: 'and', args: OWN_DAY_ROW } }),
      )
    },
  )
})

// A check-in on the event a goal names as its done event changes that goal
// (docs/agents/goals.md: a done event that is completed is the goal done). An
// unattended caller may not, unless it was told it may (`goalDoneEvent`, which
// the MCP tool passes only for a grant that holds cybond.write). The rule is
// in the status UPDATE's own WHERE, bound to the user; a read after a refused
// UPDATE only names the reason.
describe('saveDayCheckInFor with unattended: a goal’s done event', () => {
  const UNATTENDED = { unattended: true }
  const MAY_REOPEN = { unattended: true, reopenCompleted: true }
  const MAY_CHANGE_GOAL = { unattended: true, goalDoneEvent: true }
  const DID = { entries: [{ eventId: EVENT_ID, answer: 'did' }] }
  const DIDNT = { entries: [{ eventId: EVENT_ID, answer: 'didnt' }] }
  /** The read after a refused UPDATE: the user's goals that name one of the ids. */
  const GOALS_NAMING = {
    op: 'and',
    args: [
      { op: 'eq', col: 'goals.userId', val: USER_B },
      { op: 'inArray', col: 'goals.doneEventId', val: [EVENT_ID] },
    ],
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'))
    mockEventWhere.mockResolvedValue([
      {
        id: EVENT_ID,
        seriesId: null,
        startAt: START,
        endAt: END,
        fixed: false,
        tracked: false,
        status: 'pending',
      },
    ])
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning })
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function lastConditions(): unknown[] {
    return (mockUpdateWhere.mock.calls.at(-1)![0] as { args: unknown[] }).args
  }

  it.each([
    ['did', DID, UNATTENDED],
    ['didnt', DIDNT, UNATTENDED],
    ['did that may reopen', DID, MAY_REOPEN],
    ['didnt that may reopen', DIDNT, MAY_REOPEN],
  ])(
    'the status UPDATE of a %s carries the rule itself, bound to the user',
    async (_, input, rules) => {
      expect(await saveDayCheckInFor(USER_B, input, rules)).toHaveProperty('data')

      expect(lastConditions()).toContainEqual(NOT_GOAL_DONE_EVENT)
      // The happy path reads no goal: the UPDATE alone decides.
      expect(mockGoalWhere).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['did', DID, 'completed'],
    ['didnt', DIDNT, 'pending'],
  ])(
    'a %s on a done event: the UPDATE writes no row, no answer is saved, and the reason is named',
    async (_, input, status) => {
      mockUpdateReturning.mockResolvedValue([])
      mockGoalWhere.mockResolvedValue([{ eventId: EVENT_ID }])

      expect(await saveDayCheckInFor(USER_B, input, UNATTENDED)).toEqual({
        error: GOAL_DONE_CHECK_IN_ERROR,
      })

      expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status }))
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockGoalWhere).toHaveBeenCalledTimes(1)
      expect(mockGoalWhere).toHaveBeenCalledWith(GOALS_NAMING)
      expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    },
  )

  it('a refused UPDATE on an event no goal names is still the window answer', async () => {
    mockUpdateReturning.mockResolvedValue([])

    expect(await saveDayCheckInFor(USER_B, DID, UNATTENDED)).toEqual({
      error: CHECK_IN_WINDOW_ERROR,
    })
    expect(mockGoalWhere).toHaveBeenCalledWith(GOALS_NAMING)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it.each([
    { unattended: true, goalDoneEvent: false },
    { unattended: true, goalDoneEvent: 1 },
    { unattended: true, goalDoneEvent: 'true' },
  ])('only exactly goalDoneEvent: true lifts it (%o)', async (rules) => {
    await saveDayCheckInFor(USER_B, DID, rules as never)

    expect(lastConditions()).toContainEqual(NOT_GOAL_DONE_EVENT)
  })

  it.each([
    ['did', DID],
    ['didnt', DIDNT],
  ])(
    'with goalDoneEvent a %s is saved: no rule in the UPDATE and no goal read',
    async (_, input) => {
      expect(await saveDayCheckInFor(USER_B, input, MAY_CHANGE_GOAL)).toHaveProperty('data')

      expect(lastConditions()).not.toContainEqual(NOT_GOAL_DONE_EVENT)
      expect(mockGoalSubqueryWhere).not.toHaveBeenCalled()
      expect(mockInsert).toHaveBeenCalledTimes(1)
    },
  )

  it('with goalDoneEvent a refused UPDATE reads no goal and answers the window', async () => {
    mockUpdateReturning.mockResolvedValue([])

    expect(await saveDayCheckInFor(USER_B, DID, MAY_CHANGE_GOAL)).toEqual({
      error: CHECK_IN_WINDOW_ERROR,
    })
    expect(mockGoalWhere).not.toHaveBeenCalled()
  })

  it('without unattended the option is not read: the app’s UPDATE is the owner and the ids', async () => {
    mockUpdateWhere.mockResolvedValue(undefined)

    expect(await saveDayCheckInFor(USER_B, DID, { goalDoneEvent: true })).toHaveProperty('data')
    expect(await saveDayCheckInFor(USER_B, DID)).toHaveProperty('data')

    for (const [where] of mockUpdateWhere.mock.calls) {
      expect(where).toEqual({
        op: 'and',
        args: [
          { op: 'eq', col: 'events.userId', val: USER_B },
          { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
        ],
      })
    }
    expect(mockGoalSubqueryWhere).not.toHaveBeenCalled()
    expect(mockGoalWhere).not.toHaveBeenCalled()
  })
})

describe('saveDayCheckInChangesFor with a note alone', () => {
  const NOTE = { entries: [{ eventId: EVENT_ID, note: 'soup' }] }
  /** The caller's own route-less whole-event answer on the event, and no other row. */
  const OWN_ANSWER = {
    op: 'and',
    args: [
      { op: 'eq', col: 'checkIns.userId', val: USER_B },
      { op: 'inArray', col: 'checkIns.eventId', val: [EVENT_ID] },
      { op: 'isNull', col: 'checkIns.routeId' },
      { values: [undefined, '__event__'] },
    ],
  }

  beforeEach(() => {
    // The session check-in read, then the read for an answer to hold the note.
    mockCheckInWhere.mockResolvedValueOnce([]).mockResolvedValueOnce([{ eventId: EVENT_ID }])
    mockUpdateWhere.mockReturnValue({ returning: mockReturning })
  })

  it('reads and writes the caller’s own whole-event answer alone', async () => {
    expect(await saveDayCheckInChangesFor(USER_B, NOTE)).toHaveProperty('data')
    expect(mockCheckInWhere).toHaveBeenLastCalledWith(OWN_ANSWER)
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWN_ANSWER)
  })

  it('locks the event’s series before it writes the note', async () => {
    await saveDayCheckInChangesFor(USER_B, NOTE)
    const [series, ...rest] = mockBatch.mock.calls[0]![0] as unknown[]
    expect(series).toEqual({ op: 'lockSeriesOfEvents', userId: USER_B, eventIds: [EVENT_ID] })
    expect(rest).toHaveLength(1)
  })

  it('refreshes the check-ins’ pages when the answer goes between the read and the write', async () => {
    mockReturning.mockResolvedValue([])
    expect(await saveDayCheckInChangesFor(USER_B, NOTE)).toEqual({
      error: 'Failed to save check-in',
    })
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
  })

  it('writes the note with unattended, too', async () => {
    mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
    expect(await saveDayCheckInFor(USER_B, NOTE, { unattended: true }, true)).toHaveProperty('data')
    expect(mockUpdateWhere).toHaveBeenCalledWith(OWN_ANSWER)
  })
})

describe('saveDayCheckInChangesFor refused for what happened elsewhere', () => {
  // The page is read again, so the row shows what is stored and the rest can be saved.
  it.each([
    ['a deleted event', 'Event not found', () => mockEventWhere.mockResolvedValue([])],
    [
      'an event with no time left',
      'This event has no time',
      () => mockEventWhere.mockResolvedValue([{ id: EVENT_ID, startAt: null }]),
    ],
    [
      'a session check-in',
      SESSION_CHECK_IN_ERROR,
      () => mockCheckInWhere.mockResolvedValue([{ eventId: EVENT_ID }]),
    ],
    [
      'a note whose answer is gone',
      DAY_CHECK_IN_GONE_ERROR,
      () => mockCheckInWhere.mockResolvedValue([]),
    ],
  ])('refreshes the check-ins’ pages: %s', async (_name, error, change) => {
    mockEventWhere.mockResolvedValue([{ id: EVENT_ID, startAt: START, endAt: null }])
    change()
    const entries = [{ eventId: EVENT_ID, note: 'soup' }]
    expect(await saveDayCheckInChangesFor(USER_B, { entries })).toEqual({ error })
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
  })

  it('leaves the pages alone for input that does not parse', async () => {
    expect(await saveDayCheckInChangesFor(USER_B, { entries: [] })).toHaveProperty('error')
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
