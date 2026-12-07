import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// cybond-specs#26 part 2: "All in series" applies one occurrence's edit to the
// edited event and its series' FUTURE PENDING occurrences, for the session
// user only. The drizzle-orm mock builds plain objects, so each test can read
// back exactly which rows a WHERE names.

// Reads: select(...).from(table).where(...).limit(1)
const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

// Writes: update(table).set(values).where(...)[.returning(...)]
const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() =>
  vi
    .fn()
    .mockImplementation(() =>
      Object.assign(Promise.resolve(undefined), { returning: mockUpdateReturning }),
    ),
)
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

const mockLimit = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, update: mockUpdate, delete: vi.fn() },
}))
vi.mock('@/db/schema', () => ({
  events: {
    _: 'events',
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    fixed: 'events.fixed',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
  },
  eventSeries: {
    _: 'eventSeries',
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    timeZone: 'eventSeries.timeZone',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  inArray: vi.fn((col: unknown, vals: unknown) => ({ op: 'inArray', col, vals })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { updateSeriesOccurrences } from '@/server/actions/event-bulk'
import { revalidatePath } from 'next/cache'

const EVENT = '550e8400-e29b-41d4-a716-446655440000'
const SERIES = '550e8400-e29b-41d4-a716-4466554400aa'
const NOW = new Date('2026-01-01T12:00:00.000Z')
// The edited occurrence, stored Monday 09:00–10:00 UTC.
const STORED_START = '2026-01-05T09:00:00.000Z'
const STORED_END = '2026-01-05T10:00:00.000Z'
const HOUR_S = 3600

interface EditedRow {
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

function edited(overrides: Partial<EditedRow> = {}): EditedRow {
  return {
    seriesId: SERIES,
    startAt: new Date(STORED_START),
    endAt: new Date(STORED_END),
    allDay: false,
    ...overrides,
  }
}

/**
 * Queues the reads in call order: the edited row, its series (zone), then —
 * only for a time change without allowFixed — the fixed probe.
 */
function reads(
  row: EditedRow | null = edited(),
  timeZone: string | null = 'America/New_York',
  fixedRows: readonly { id: string }[] = [],
): void {
  mockSelectLimit
    .mockResolvedValueOnce(row === null ? [] : [row])
    .mockResolvedValueOnce([{ timeZone }])
    .mockResolvedValueOnce(fixedRows)
}

const USER = { op: 'eq', col: 'events.userId', val: 'user-123' }

/** The rows "All in series" may touch: the edited one, or this series' future pending ones. */
const TARGETS = {
  op: 'and',
  args: [
    USER,
    { op: 'eq', col: 'events.seriesId', val: SERIES },
    {
      op: 'or',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT },
        {
          op: 'and',
          args: [
            { op: 'eq', col: 'events.status', val: 'pending' },
            { op: 'gt', col: 'events.startAt', val: NOW },
          ],
        },
      ],
    },
  ],
}

const MOVE = {
  eventId: EVENT,
  startAt: '2026-01-05T10:00:00.000Z',
  endAt: '2026-01-05T11:30:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  for (const m of [mockSelectLimit, mockUpdateReturning, mockLimit]) m.mockReset()
  mockLimit.mockResolvedValue({ success: true })
  mockUpdateReturning.mockResolvedValue([{ id: EVENT }, { id: 'other' }])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('updateSeriesOccurrences guards', () => {
  it('returns Unauthorized without a session and never reads', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Too many requests' })
    expect(mockLimit).toHaveBeenCalledWith('user-123')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects invalid input before reading anything', async () => {
    for (const input of [
      { ...MOVE, eventId: 'nope' },
      { ...MOVE, userId: 'other-user' },
      { eventId: EVENT, startAt: MOVE.startAt },
      { eventId: EVENT, endAt: MOVE.endAt },
      { ...MOVE, endAt: MOVE.startAt },
      { eventId: EVENT, allDay: true },
      { eventId: EVENT },
      { eventId: EVENT, fields: {} },
      { eventId: EVENT, fields: { title: '' } },
      { eventId: EVENT, fields: { tracked: true } },
      { eventId: EVENT, fields: { startAt: MOVE.startAt } },
    ]) {
      const result = await updateSeriesOccurrences(input)
      expect(result, JSON.stringify(input)).toHaveProperty('error')
      expect((result as { error: unknown }).error).not.toBe('Not found')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("reads the edited event by id AND the session user, and refuses another user's", async () => {
    reads(null)
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Not found' })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [{ op: 'eq', col: 'events.id', val: EVENT }, USER],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses an event that belongs to no series', async () => {
    reads(edited({ seriesId: null }))
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event is not in a series' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("reads the series by id AND the session user, and refuses one that isn't theirs", async () => {
    mockSelectLimit.mockResolvedValueOnce([edited()]).mockResolvedValueOnce([])
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'Not found' })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SERIES },
        { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
      ],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a time change for an event with no stored time', async () => {
    reads(edited({ startAt: null, endAt: null }))
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event has no time' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('updateSeriesOccurrences — time', () => {
  it("shifts the edited event and the series' future pending occurrences in one statement", async () => {
    reads()
    const result = await updateSeriesOccurrences(MOVE)
    expect(result).toEqual({ data: { count: 2 } })

    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ _: 'events' }))
    expect(mockUpdateWhere).toHaveBeenCalledWith(TARGETS)
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    // Start: one wall-clock hour later in the series' zone, on every row.
    const start = set.startAt as { text: string; values: unknown[] }
    expect(start.text).toMatch(/AT TIME ZONE/)
    expect(start.text).toMatch(/make_interval\(secs => \?/)
    expect(start.values).toEqual(['events.startAt', 'America/New_York', HOUR_S, 'America/New_York'])
    // End: the new start plus the edited event's new length (1.5 h).
    const end = set.endAt as { values: unknown[] }
    expect(end.values).toEqual([start, HOUR_S * 1.5])
    // A moved start re-arms each reminder; allDay was not sent, so it stays.
    expect(set.reminderSentAt).toBeNull()
    expect(set).not.toHaveProperty('allDay')
    expect(set.updatedAt).toEqual(NOW)
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/habits')
  })

  it('shifts in UTC when the series has no zone', async () => {
    reads(edited(), null)
    await updateSeriesOccurrences(MOVE)
    const start = mockUpdateSet.mock.calls[0]![0].startAt as { values: unknown[] }
    expect(start.values).toEqual(['events.startAt', 'UTC', HOUR_S, 'UTC'])
  })

  it('keeps the reminder armed on a resize that leaves the start alone', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, startAt: STORED_START })
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect((set.startAt as { values: unknown[] }).values[2]).toBe(0)
    expect((set.endAt as { values: unknown[] }).values[1]).toBe(HOUR_S * 2.5)
    expect(set).not.toHaveProperty('reminderSentAt')
  })

  it('carries All day to every row when the edit sends it', async () => {
    reads()
    await updateSeriesOccurrences({ ...MOVE, allDay: true })
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({ allDay: true })
  })

  it('writes no time when the edit sends the stored one', async () => {
    reads()
    await updateSeriesOccurrences({
      eventId: EVENT,
      startAt: STORED_START,
      endAt: STORED_END,
      allDay: false,
      fields: { color: 'blue' },
    })
    const set = mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
    expect(set).not.toHaveProperty('startAt')
    expect(set).not.toHaveProperty('endAt')
    expect(set).not.toHaveProperty('allDay')
    // No time change: no fixed probe (only the edited row and series reads ran).
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })
})

describe('updateSeriesOccurrences — fixed', () => {
  it('refuses to move when any target row is fixed and nobody confirmed', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    expect(await updateSeriesOccurrences(MOVE)).toEqual({ error: 'This event is fixed' })
    // The probe looks for a fixed row among exactly the target rows.
    expect(mockSelectWhere).toHaveBeenNthCalledWith(3, {
      op: 'and',
      args: [TARGETS, { op: 'eq', col: 'events.fixed', val: true }],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('moves fixed rows when allowFixed says a person confirmed', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    expect(await updateSeriesOccurrences({ ...MOVE, allowFixed: true })).toEqual({
      data: { count: 2 },
    })
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })

  it('moves fixed rows when the same call un-fixes them', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    const result = await updateSeriesOccurrences({ ...MOVE, fields: { fixed: false } })
    expect(result).toEqual({ data: { count: 2 } })
    expect(mockUpdateSet.mock.calls[0]![0]).toMatchObject({ fixed: false })
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })

  it('lets a non-time edit through on fixed rows, as updateEvent does', async () => {
    reads(edited(), 'UTC', [{ id: 'fixed-one' }])
    const result = await updateSeriesOccurrences({ eventId: EVENT, fields: { title: 'Gym' } })
    expect(result).toEqual({ data: { count: 2 } })
    expect(mockSelect).toHaveBeenCalledTimes(2)
  })
})

describe('updateSeriesOccurrences — fields', () => {
  it('writes the fields to the target rows and to the series row, both user-scoped', async () => {
    reads()
    const fields = {
      title: 'Gym',
      color: null,
      location: 'Hall',
      description: null,
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: false,
      fixed: true,
      details: [{ kind: 'note', id: 'n1', text: 'Bring water', shared: false }],
    }
    const result = await updateSeriesOccurrences({ eventId: EVENT, fields })
    expect(result).toEqual({ data: { count: 2 } })

    expect(mockUpdate).toHaveBeenCalledTimes(2)
    expect(mockUpdate).toHaveBeenNthCalledWith(1, expect.objectContaining({ _: 'events' }))
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, { ...fields, updatedAt: NOW })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(1, TARGETS)
    // The series' fill fields follow, so occurrences generated later match.
    expect(mockUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({ _: 'eventSeries' }))
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { ...fields, updatedAt: NOW })
    expect(mockUpdateWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SERIES },
        { op: 'eq', col: 'eventSeries.userId', val: 'user-123' },
      ],
    })
  })

  it('re-arms the reminders when the lead time changes', async () => {
    reads()
    await updateSeriesOccurrences({ eventId: EVENT, fields: { remindMinutesBefore: 10 } })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, {
      remindMinutesBefore: 10,
      reminderSentAt: null,
      updatedAt: NOW,
    })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { remindMinutesBefore: 10, updatedAt: NOW })
  })

  it('writes no series row for a time-only change', async () => {
    reads()
    await updateSeriesOccurrences(MOVE)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })
})
