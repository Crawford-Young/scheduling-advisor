import { describe, it, expect, vi, beforeEach } from 'vitest'

// The userId-parameter "All in series" core (cybond-specs#37): identity is the
// caller's argument, never a session read, and every statement is scoped to
// it. The full behaviour is pinned through the action wrapper in
// src/server/actions/event-bulk.series.test.ts; these cases pin the core's
// own contract.

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockSelectLimit }))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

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

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect, update: mockUpdate } }))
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
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  sql: vi.fn(() => ({ op: 'sql' })),
}))

import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'

const USER_B = 'user-b'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440000'
const SERIES_ID = '660e8400-e29b-41d4-a716-446655440001'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('updateSeriesOccurrencesFor', () => {
  it('reads the edited event and its series, and writes, only for the given user', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([
        {
          seriesId: SERIES_ID,
          startAt: new Date('2026-01-05T14:00:00.000Z'),
          endAt: new Date('2026-01-05T15:00:00.000Z'),
          allDay: false,
          fixed: false,
        },
      ])
      .mockResolvedValueOnce([{ freq: 'weekly', timeZone: 'UTC' }])
    mockUpdateReturning.mockResolvedValueOnce([{ id: EVENT_ID }, { id: 'later' }])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Renamed' },
    })

    expect(result).toEqual({ data: { count: 2 } })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(1, {
      op: 'and',
      args: [
        { op: 'eq', col: 'events.id', val: EVENT_ID },
        { op: 'eq', col: 'events.userId', val: USER_B },
      ],
    })
    expect(mockSelectWhere).toHaveBeenNthCalledWith(2, {
      op: 'and',
      args: [
        { op: 'eq', col: 'eventSeries.id', val: SERIES_ID },
        { op: 'eq', col: 'eventSeries.userId', val: USER_B },
      ],
    })
    const eventsWhere = mockUpdateWhere.mock.calls[0]?.[0] as { args: unknown[] }
    expect(eventsWhere.args[0]).toEqual({ op: 'eq', col: 'events.userId', val: USER_B })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('answers Not found for an event the user does not own, and writes nothing', async () => {
    mockSelectLimit.mockResolvedValueOnce([])

    const result = await updateSeriesOccurrencesFor(USER_B, {
      eventId: EVENT_ID,
      fields: { title: 'Mine now' },
    })

    expect(result).toEqual({ error: 'Not found' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('validates the input itself: a malformed payload reads nothing', async () => {
    const result = await updateSeriesOccurrencesFor(USER_B, { eventId: 'nope' })

    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
