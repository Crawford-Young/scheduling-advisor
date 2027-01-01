import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/db', () => ({
  db: {
    select: mockSelect,
  },
}))

vi.mock('@/db/schema', () => ({
  events: {},
  eventSeries: {
    id: Symbol('eventSeries.id'),
    userId: Symbol('eventSeries.userId'),
  },
}))

vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  and: vi.fn((...conditions: unknown[]) => ({ op: 'and', conditions })),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mockWhere.mockResolvedValue([])
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

describe('getSeriesForUser', () => {
  it('returns the rows resolved by the query', async () => {
    const rows = [{ id: 's1' }, { id: 's2' }]
    mockWhere.mockResolvedValueOnce(rows)
    const { getSeriesForUser } = await import('./series')

    const result = await getSeriesForUser('user-1')

    expect(result).toEqual(rows)
  })

  it('scopes the query to eventSeries.userId via eq, selecting from eventSeries', async () => {
    const { eventSeries } = await import('@/db/schema')
    const { eq } = await import('drizzle-orm')
    const { getSeriesForUser } = await import('./series')

    await getSeriesForUser('user-1')

    expect(vi.mocked(eq)).toHaveBeenCalledWith(eventSeries.userId, 'user-1')
    expect(mockSelect).toHaveBeenCalled()
    expect(mockFrom).toHaveBeenCalledWith(eventSeries)
  })

  it('returns an empty array when the user has no series rows', async () => {
    mockWhere.mockResolvedValueOnce([])
    const { getSeriesForUser } = await import('./series')

    const result = await getSeriesForUser('user-1')

    expect(result).toEqual([])
  })
})

describe('getSeriesByIdForUser', () => {
  const mockLimit = vi.fn()

  beforeEach(() => {
    mockLimit.mockResolvedValue([])
    mockWhere.mockReturnValue({ limit: mockLimit })
  })

  it('returns the one row owned by the user with that id', async () => {
    const row = { id: 's1', userId: 'user-1' }
    mockLimit.mockResolvedValueOnce([row])
    const { getSeriesByIdForUser } = await import('./series')

    await expect(getSeriesByIdForUser('user-1', 's1')).resolves.toEqual(row)
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('scopes the read to BOTH the user and the id', async () => {
    const { eventSeries } = await import('@/db/schema')
    const { and } = await import('drizzle-orm')
    const { getSeriesByIdForUser } = await import('./series')

    await getSeriesByIdForUser('user-1', 's1')

    expect(mockFrom).toHaveBeenCalledWith(eventSeries)
    expect(vi.mocked(and)).toHaveBeenCalledWith(
      { op: 'eq', col: eventSeries.userId, val: 'user-1' },
      { op: 'eq', col: eventSeries.id, val: 's1' },
    )
  })

  it('returns null when no row of theirs has that id', async () => {
    const { getSeriesByIdForUser } = await import('./series')

    await expect(getSeriesByIdForUser('user-1', 'someone-elses')).resolves.toBeNull()
  })
})
