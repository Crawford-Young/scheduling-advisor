import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockOrderBy = vi.hoisted(() => vi.fn().mockResolvedValue([{ id: 'evt-1', title: 'Lunch' }]))
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockOrderBy }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  eventSeries: {},
  events: {
    id: 'events.id',
    userId: 'events.userId',
    tracked: 'events.tracked',
    seriesId: 'events.seriesId',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    createdAt: 'events.createdAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  desc: vi.fn((col: unknown) => ({ op: 'desc', col })),
}))

import { getUserEvents } from '@/server/queries/events'
import { events } from '@/db/schema'

describe('getUserEvents', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns events for the authenticated user', async () => {
    const result = await getUserEvents()

    expect(result).toEqual([{ id: 'evt-1', title: 'Lunch' }])
    expect(mockSelect).toHaveBeenCalled()
    expect(mockFrom).toHaveBeenCalledWith(events)
  })

  it('returns empty array when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await getUserEvents()

    expect(result).toEqual([])
    expect(mockSelect).not.toHaveBeenCalled()
  })
})
