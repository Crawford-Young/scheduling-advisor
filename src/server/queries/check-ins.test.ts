import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckInResults } from '@/lib/schemas/session-plan'

const mockLimit = vi.hoisted(() => vi.fn())
const mockGroupBy = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
    results: 'checkIns.results',
    occurredAt: 'checkIns.occurredAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lt: vi.fn((col: unknown, val: unknown) => ({ op: 'lt', col, val })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { auth } from '@/auth'
import { checkIns } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import { getCheckInForEvent, getWeeklyCheckInCounts } from './check-ins'

const USER_ID = 'user-1'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const RESULTS: CheckInResults = [
  { itemId: 'goblet', status: 'done', actual: { kind: 'sets', reps: [8, 8], weight: '25 lb' } },
]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  mockSelect.mockReturnValue({ from: mockFrom })
  mockFrom.mockReturnValue({ where: mockWhere })
  mockWhere.mockReturnValue({ limit: mockLimit, groupBy: mockGroupBy })
})

describe('getCheckInForEvent', () => {
  it("returns the caller's saved route, results and their moment, read owner-scoped", async () => {
    const updatedAt = '2026-12-03T10:00:00.000Z'
    mockLimit.mockResolvedValueOnce([
      { id: 'ci-1', routeId: 'main', results: RESULTS, updatedAt: new Date(updatedAt) },
    ])

    expect(await getCheckInForEvent(EVENT_ID)).toEqual({
      routeId: 'main',
      results: RESULTS,
      updatedAt,
    })
    expect(mockFrom).toHaveBeenCalledWith(checkIns)
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: checkIns.eventId, val: EVENT_ID },
        { op: 'eq', col: checkIns.userId, val: USER_ID },
      ],
    })
  })

  it('returns null when there is no check-in yet', async () => {
    mockLimit.mockResolvedValueOnce([])
    expect(await getCheckInForEvent(EVENT_ID)).toBeNull()
  })

  it('returns null without a session or for a malformed id, before the database', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getCheckInForEvent(EVENT_ID)).toBeNull()
    expect(await getCheckInForEvent('not-a-guid')).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reports stored results that no longer parse and treats them as absent', async () => {
    mockLimit.mockResolvedValueOnce([
      { id: 'ci-9', routeId: 'main', results: [{ itemId: 'x', status: 'maybe' }] },
    ])
    expect(await getCheckInForEvent(EVENT_ID)).toBeNull()
    expect(reportMessage).toHaveBeenCalledWith('Invalid check-in results on check-in ci-9')
  })
})

describe('getWeeklyCheckInCounts — UTC ISO weeks (Monday 00:00 UTC)', () => {
  // Wednesday 3 Dec 2026, 10:00 UTC: this week started Monday 30 Nov.
  const NOW = new Date('2026-12-03T10:00:00.000Z')

  it('counts check-ins per week, grouped in SQL by the session time', async () => {
    mockGroupBy.mockResolvedValueOnce([
      { weekStart: '2026-11-30', count: 3 },
      { weekStart: '2026-11-16', count: 1 },
    ])

    const counts = await getWeeklyCheckInCounts(USER_ID, 3, NOW)

    // Dense, oldest first, zero for a week with none.
    expect(counts).toEqual([
      { weekStart: '2026-11-16', count: 1 },
      { weekStart: '2026-11-23', count: 0 },
      { weekStart: '2026-11-30', count: 3 },
    ])
    const selection = mockSelect.mock.calls[0]![0] as Record<
      string,
      { text: string; values: unknown[] }
    >
    expect(selection.weekStart!.text).toBe(
      "to_char(date_trunc('week', ? AT TIME ZONE 'UTC'), 'YYYY-MM-DD')",
    )
    expect(selection.weekStart!.values).toEqual([checkIns.occurredAt])
    expect(selection.count!.text).toBe('count(*)::int')
    expect(mockWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: checkIns.userId, val: USER_ID },
        { op: 'gte', col: checkIns.occurredAt, val: new Date('2026-11-16T00:00:00.000Z') },
        { op: 'lt', col: checkIns.occurredAt, val: new Date('2026-12-07T00:00:00.000Z') },
      ],
    })
    expect(mockGroupBy).toHaveBeenCalledWith(selection.weekStart)
  })

  it('starts the week on Monday 00:00 UTC, so a Sunday-night session is the old week', async () => {
    mockGroupBy.mockResolvedValueOnce([])
    // Sunday 6 Dec 2026, 23:59 UTC still belongs to the week of Monday 30 Nov.
    const counts = await getWeeklyCheckInCounts(USER_ID, 1, new Date('2026-12-06T23:59:00.000Z'))
    expect(counts).toEqual([{ weekStart: '2026-11-30', count: 0 }])
    // Monday 7 Dec, 00:00 UTC opens the next week.
    mockGroupBy.mockResolvedValueOnce([])
    expect(await getWeeklyCheckInCounts(USER_ID, 1, new Date('2026-12-07T00:00:00.000Z'))).toEqual([
      { weekStart: '2026-12-07', count: 0 },
    ])
  })

  it('keeps the window between 1 and 52 weeks', async () => {
    mockGroupBy.mockResolvedValue([])
    expect(await getWeeklyCheckInCounts(USER_ID, 0, NOW)).toHaveLength(1)
    expect(await getWeeklyCheckInCounts(USER_ID, 500, NOW)).toHaveLength(52)
    expect(await getWeeklyCheckInCounts(USER_ID, 2.7, NOW)).toHaveLength(2)
  })

  it('treats a weeks value that is not a number as one week', async () => {
    mockGroupBy.mockResolvedValue([])
    expect(await getWeeklyCheckInCounts(USER_ID, Number.NaN, NOW)).toEqual([
      { weekStart: '2026-11-30', count: 0 },
    ])
  })

  it('defaults to the current time', async () => {
    mockGroupBy.mockResolvedValueOnce([])
    const counts = await getWeeklyCheckInCounts(USER_ID, 1)
    expect(counts).toHaveLength(1)
    expect(new Date(`${counts[0]!.weekStart}T00:00:00.000Z`).getUTCDay()).toBe(1)
  })
})
