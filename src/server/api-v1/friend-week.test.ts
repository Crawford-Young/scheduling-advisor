// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The read behind GET /api/v1/friends/{friendshipId}/week (docs/agents/api-v1.md):
// whose week it asks the profile query for, and the shape it answers. What that
// query lets a friend see is tests/integration/api-v1-friends.pg.test.ts.

const getFriends = vi.hoisted(() => vi.fn())
const getProfileWeekEvents = vi.hoisted(() => vi.fn())
const storedTimeZone = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/server/queries/friends', () => ({
  getFriends,
  getIncomingRequests: vi.fn(),
  getOutgoingRequests: vi.fn(),
}))
vi.mock('@/server/queries/profile', () => ({ getProfileWeekEvents }))
vi.mock('@/server/core/friends', () => ({}))
vi.mock('@/server/core/read-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/read-rows')>()),
  storedTimeZone,
}))

import { friendWeekSchema } from '@/lib/api-v1/contract'
import { NOT_FOUND } from '@/lib/refusals'
import { getAppFriendWeekFor } from '@/server/api-v1/friend-week'
import { READ_FAILED } from '@/server/core/read-rows'

const USER = 'user-a'
const FRIEND = 'user-b'
const ID_1 = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const ID_2 = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const ID_3 = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const ID_4 = '44444444-4444-4444-8444-aaaaaaaaaaaa'
const WEDNESDAY = '2027-01-06'

beforeEach(() => {
  vi.resetAllMocks()
  getProfileWeekEvents.mockResolvedValue([])
  storedTimeZone.mockResolvedValue('America/Chicago')
})

describe('getAppFriendWeekFor', () => {
  beforeEach(() => {
    getFriends.mockResolvedValue([
      { friendshipId: ID_1, userId: FRIEND, username: 'ada', name: 'Ada', image: null },
    ])
  })

  it('reads the Sunday-to-Saturday week that holds the date, in the zone asked for', async () => {
    const result = await getAppFriendWeekFor(USER, ID_1, {
      week: WEDNESDAY,
      timeZone: 'Asia/Tokyo',
    })

    expect(getProfileWeekEvents).toHaveBeenCalledWith(USER, FRIEND, '2027-01-03', 'Asia/Tokyo')
    expect(result).toEqual({
      data: {
        friend: { friendshipId: ID_1, username: 'ada', name: 'Ada', image: null },
        timeZone: 'Asia/Tokyo',
        weekStart: '2027-01-03',
        weekEnd: '2027-01-09',
        events: [],
      },
    })
  })

  it('answers not found for a friend without a username, who has no profile page', async () => {
    vi.mocked(getFriends).mockResolvedValue([
      { friendshipId: ID_1, userId: FRIEND, username: null, name: 'Ada', image: null },
    ])
    expect(await getAppFriendWeekFor(USER, ID_1, { week: WEDNESDAY })).toEqual({
      error: NOT_FOUND,
    })
    expect(getProfileWeekEvents).not.toHaveBeenCalled()
  })

  it("uses the caller's stored zone when none is asked for", async () => {
    await getAppFriendWeekFor(USER, ID_1, { week: WEDNESDAY })

    expect(storedTimeZone).toHaveBeenCalledWith(USER)
    expect(getProfileWeekEvents).toHaveBeenCalledWith(USER, FRIEND, '2027-01-03', 'America/Chicago')
  })

  it('takes an id in capitals', async () => {
    const result = await getAppFriendWeekFor(USER, ID_1.toUpperCase(), { week: WEDNESDAY })

    expect(result).toHaveProperty('data')
  })

  it.each([
    ['an id that is no friendship of theirs', ID_2],
    ['a malformed id', 'nope'],
  ])('answers not found for %s, and reads no event', async (_, friendshipId) => {
    expect(await getAppFriendWeekFor(USER, friendshipId, { week: WEDNESDAY })).toEqual({
      error: NOT_FOUND,
    })
    expect(getProfileWeekEvents).not.toHaveBeenCalled()
  })

  it('answers each event field by field, in start order, a busy one with its times only', async () => {
    const startAt = new Date('2027-01-05T15:00:00.000Z')
    const endAt = new Date('2027-01-05T16:00:00.000Z')
    const shared = {
      kind: 'public' as const,
      title: 'Run',
      startAt,
      endAt,
      allDay: false,
      color: null,
      location: null,
      description: null,
      completed: true,
      details: [{ id: 'n', kind: 'note' as const, text: 'Easy pace' }],
    }
    getProfileWeekEvents.mockResolvedValue([
      { ...shared, id: ID_3, ownerNote: 'not in the contract' },
      { ...shared, id: ID_2 },
      { kind: 'busy', id: ID_4, startAt: new Date('2027-01-04T15:00:00.000Z'), endAt },
    ])

    const result = await getAppFriendWeekFor(USER, ID_1, { week: WEDNESDAY })

    const answered = {
      ...shared,
      startAt: '2027-01-05T15:00:00.000Z',
      endAt: '2027-01-05T16:00:00.000Z',
    }
    expect(result).toMatchObject({ data: { friend: { friendshipId: ID_1 } } })
    const data = 'data' in result ? result.data : null
    expect(data?.events).toEqual([
      { kind: 'busy', startAt: '2027-01-04T15:00:00.000Z', endAt: '2027-01-05T16:00:00.000Z' },
      { ...answered, id: ID_2 },
      { ...answered, id: ID_3 },
    ])
    expect(friendWeekSchema.safeParse(data).success).toBe(true)
  })

  it('answers a failed read as one', async () => {
    getProfileWeekEvents.mockRejectedValue(new Error('down'))

    expect(await getAppFriendWeekFor(USER, ID_1, { week: WEDNESDAY })).toEqual({
      error: READ_FAILED,
    })
  })
})
