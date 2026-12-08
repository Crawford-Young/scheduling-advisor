import { describe, it, expect, vi, beforeEach } from 'vitest'

// The userId-parameter series core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full series behaviour is pinned through the action wrappers in
// src/server/actions/series.test.ts; these cases pin the core's own contract.

const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockInsertValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockInsertReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockInsertValues }))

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

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())
const mockGenerateEventsForSeries = vi.hoisted(() => vi.fn().mockResolvedValue(0))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ generateEventsForSeries: mockGenerateEventsForSeries }))
vi.mock('@/server/sharing-defaults', () => ({
  resolveSharingFor: vi.fn().mockResolvedValue({
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  }),
}))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, select: mockSelect, update: mockUpdate, delete: mockDelete },
}))

vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    status: 'events.status',
    startAt: 'events.startAt',
  },
  eventSeries: { id: 'eventSeries.id', userId: 'eventSeries.userId' },
}))

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
}))

import {
  createDaySeriesFor,
  createSeriesFor,
  deleteSeriesFor,
  updateSeriesFor,
} from '@/server/core/series'

const USER_B = 'user-b'
const SERIES_ID = '550e8400-e29b-41d4-a716-446655440000'

/** The `and(eq(id), eq(userId))` predicate every series-row statement binds. */
const SERIES_OWNED_BY_B = {
  op: 'and',
  args: [
    { op: 'eq', col: 'eventSeries.id', val: SERIES_ID },
    { op: 'eq', col: 'eventSeries.userId', val: USER_B },
  ],
}

/** The future-pending-occurrences predicate, bound to the given user. */
const FUTURE_PENDING_OF_B = {
  op: 'and',
  args: [
    { op: 'eq', col: 'events.seriesId', val: SERIES_ID },
    { op: 'eq', col: 'events.userId', val: USER_B },
    { op: 'eq', col: 'events.status', val: 'pending' },
    { op: 'gt', col: 'events.startAt', val: expect.any(Date) },
  ],
}

const WEEKLY = {
  title: 'Standup',
  freq: 'weekly' as const,
  weekdays: [1, 3, 5],
  startMinutes: 540,
  durationMin: 30,
}

function seriesRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SERIES_ID,
    userId: USER_B,
    ...WEEKLY,
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    details: [],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    timeZone: null,
    until: null,
    startsAt: null,
    generatedThrough: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createSeriesFor', () => {
  it('inserts under the given userId and generates, without a session or rate limit', async () => {
    const row = seriesRow()
    mockInsertReturning.mockResolvedValueOnce([row])

    const result = await createSeriesFor(USER_B, WEEKLY)

    expect(result).toEqual({ data: row })
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_B }))
    expect(mockGenerateEventsForSeries).toHaveBeenCalledWith(row, expect.any(Date))
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('validates the input itself: an invalid rule writes nothing', async () => {
    const result = await createSeriesFor(USER_B, { ...WEEKLY, weekdays: [] })

    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

describe('createDaySeriesFor', () => {
  it('inserts one weekly series under the given userId', async () => {
    const row = seriesRow({ timeZone: 'America/New_York' })
    mockInsertReturning.mockResolvedValueOnce([row])

    const result = await createDaySeriesFor(USER_B, {
      title: 'Span',
      weekdays: [1, 2, 3],
      startMinutes: 540,
      durationMin: 60,
      timeZone: 'America/New_York',
      anchorStartAt: '2026-01-05T14:00:00.000Z',
      until: '2026-01-08T04:59:59.999Z',
    })

    expect(result).toEqual({ data: row })
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_B, freq: 'weekly' }),
    )
    expect(mockAuth).not.toHaveBeenCalled()
  })
})

describe('updateSeriesFor', () => {
  it('reads and writes only the given user’s series', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    const updated = seriesRow({ title: 'Daily sync' })
    mockUpdateReturning.mockResolvedValueOnce([updated])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Daily sync' })

    expect(result).toEqual({ data: updated })
    expect(mockSelectWhere).toHaveBeenCalledWith(SERIES_OWNED_BY_B)
    expect(mockUpdateWhere).toHaveBeenCalledWith(SERIES_OWNED_BY_B)
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('answers Not found for a series the user does not own, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, title: 'Mine now' })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a rule change on a fixed series unless the same call un-fixes it', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow({ fixed: true })])

    const result = await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(result).toEqual({ error: 'This series is fixed' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('regenerates only the given user’s future pending occurrences on a rule change', async () => {
    mockSelectLimit.mockResolvedValueOnce([seriesRow()])
    mockUpdateReturning.mockResolvedValueOnce([seriesRow({ startMinutes: 600 })])

    await updateSeriesFor(USER_B, { id: SERIES_ID, startMinutes: 600 })

    expect(mockDeleteWhere).toHaveBeenCalledWith(FUTURE_PENDING_OF_B)
  })
})

describe('deleteSeriesFor', () => {
  it('deletes only the given user’s series and future pending occurrences', async () => {
    mockDeleteReturning.mockResolvedValueOnce([{ id: SERIES_ID }])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'deleteFuture' })

    expect(result).toEqual({ data: { success: true } })
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(1, FUTURE_PENDING_OF_B)
    expect(mockDeleteWhere).toHaveBeenNthCalledWith(2, SERIES_OWNED_BY_B)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('answers Not found when the user owns no such series', async () => {
    mockDeleteReturning.mockResolvedValueOnce([])

    const result = await deleteSeriesFor(USER_B, { id: SERIES_ID, mode: 'keep' })

    expect(result).toEqual({ error: 'Not found' })
  })
})
