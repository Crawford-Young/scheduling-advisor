import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockOrderBy = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockOrderBy }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  userGear: {
    id: 'userGear.id',
    userId: 'userGear.userId',
    name: 'userGear.name',
    nameKey: 'userGear.nameKey',
    activityGroup: 'userGear.activityGroup',
    createdAt: 'userGear.createdAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
}))

import { auth } from '@/auth'
import { userGear } from '@/db/schema'
import { getMyGear } from './gear'

const USER_ID = 'user-1'
const ROWS = [
  { id: 'gear-1', name: 'Pull-Up Bar', group: 'workout' },
  { id: 'gear-2', name: 'Yoga mat', group: 'stretch' },
]

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
  mockOrderBy.mockResolvedValue(ROWS)
})

describe('getMyGear', () => {
  it('takes no argument: the owner is the session user', () => {
    expect(getMyGear).toHaveLength(0)
  })

  it('returns nothing, and reads nothing, when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getMyGear()).toEqual([])
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('selects id, name and group by name, never whole rows', async () => {
    expect(await getMyGear()).toEqual(ROWS)
    expect(mockSelect).toHaveBeenCalledWith({
      id: userGear.id,
      name: userGear.name,
      group: userGear.activityGroup,
    })
    expect(mockFrom).toHaveBeenCalledWith(userGear)
  })

  it('binds the session user in SQL and orders oldest first, ties by id', async () => {
    await getMyGear()
    expect(mockWhere).toHaveBeenCalledWith({ op: 'eq', col: userGear.userId, val: USER_ID })
    expect(mockOrderBy).toHaveBeenCalledWith(
      { op: 'asc', col: userGear.createdAt },
      { op: 'asc', col: userGear.id },
    )
  })
})
