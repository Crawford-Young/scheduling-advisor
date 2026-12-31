// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's friends core (docs/agents/api-v1.md): the order and shape of
// its answers, and what a repeat answers. Which rows each statement reaches is
// tests/integration/api-v1-friends.pg.test.ts.

const queries = vi.hoisted(() => ({
  getFriends: vi.fn(),
  getIncomingRequests: vi.fn(),
  getOutgoingRequests: vi.fn(),
}))
const writes = vi.hoisted(() => ({
  acceptFriendRequestFor: vi.fn(),
  declineFriendRequestFor: vi.fn(),
  removeFriendFor: vi.fn(),
}))
const acceptedBefore = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: acceptedBefore }) }) }) },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/server/queries/friends', () => queries)
vi.mock('@/server/core/friends', () => writes)

import { friendsSchema } from '@/lib/api-v1/contract'
import { FRIENDSHIP_NOT_FOUND, REQUEST_NOT_FOUND } from '@/lib/friendship-refusals'
import {
  acceptAppFriendRequestFor,
  declineAppFriendRequestFor,
  getAppFriendsFor,
  removeAppFriendFor,
} from '@/server/core/app-friends'
import { READ_FAILED } from '@/server/core/read-rows'

const USER = 'user-a'
const FRIEND = 'user-b'
const ID_1 = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const ID_2 = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const ID_3 = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const ID_4 = '44444444-4444-4444-8444-aaaaaaaaaaaa'

interface Person {
  readonly friendshipId: string
  readonly userId: string
  readonly username: string | null
  readonly name: string | null
  readonly image: string | null
}

function person(friendshipId: string, fields: Partial<Person> = {}): Person {
  return { friendshipId, userId: FRIEND, username: null, name: null, image: null, ...fields }
}

beforeEach(() => {
  vi.resetAllMocks()
  queries.getFriends.mockResolvedValue([])
  queries.getIncomingRequests.mockResolvedValue([])
  queries.getOutgoingRequests.mockResolvedValue([])
  acceptedBefore.mockResolvedValue([])
})

describe('getAppFriendsFor', () => {
  it('orders friends by name, else username, letter case ignored, equal ones by id', async () => {
    queries.getFriends.mockResolvedValue([
      person(ID_4, { name: 'cleo' }),
      person(ID_3, { username: 'Bram' }),
      person(ID_2, { name: 'Ada', username: 'zed' }),
      person(ID_1, { name: 'Cleo' }),
    ])

    const result = await getAppFriendsFor(USER)

    expect(queries.getFriends).toHaveBeenCalledWith(USER)
    expect(result).toMatchObject({
      data: {
        friends: [
          { friendshipId: ID_2 },
          { friendshipId: ID_3 },
          { friendshipId: ID_1 },
          { friendshipId: ID_4 },
        ],
      },
    })
  })

  it('puts a person with neither name nor username first', async () => {
    queries.getFriends.mockResolvedValue([person(ID_1, { name: 'Ada' }), person(ID_2)])

    expect(await getAppFriendsFor(USER)).toMatchObject({
      data: { friends: [{ friendshipId: ID_2 }, { friendshipId: ID_1 }] },
    })
  })

  it('orders requests newest first, equal ones by id', async () => {
    const older = new Date('2027-01-01T10:00:00.000Z')
    const newer = new Date('2027-01-02T10:00:00.000Z')
    const rows = [
      { ...person(ID_3), createdAt: older },
      { ...person(ID_1), createdAt: older },
      { ...person(ID_2), createdAt: newer },
    ]
    queries.getIncomingRequests.mockResolvedValue(rows)
    queries.getOutgoingRequests.mockResolvedValue(rows)
    const ordered = [
      { friendshipId: ID_2, requestedAt: '2027-01-02T10:00:00.000Z' },
      { friendshipId: ID_1, requestedAt: '2027-01-01T10:00:00.000Z' },
      { friendshipId: ID_3, requestedAt: '2027-01-01T10:00:00.000Z' },
    ]

    expect(await getAppFriendsFor(USER)).toMatchObject({
      data: { incoming: ordered, outgoing: ordered },
    })
  })

  it('answers the contract and no user id', async () => {
    const ada = person(ID_1, { name: 'Ada', username: 'ada', image: 'https://img.test/a.png' })
    queries.getFriends.mockResolvedValue([ada])
    queries.getIncomingRequests.mockResolvedValue([{ ...person(ID_2), createdAt: new Date(0) }])

    const result = await getAppFriendsFor(USER)

    expect(result).toEqual({
      data: {
        friends: [
          { friendshipId: ID_1, username: 'ada', name: 'Ada', image: 'https://img.test/a.png' },
        ],
        incoming: [
          {
            friendshipId: ID_2,
            username: null,
            name: null,
            image: null,
            requestedAt: '1970-01-01T00:00:00.000Z',
          },
        ],
        outgoing: [],
      },
    })
    expect(friendsSchema.safeParse('data' in result ? result.data : null).success).toBe(true)
  })

  it('answers a failed read as one', async () => {
    queries.getFriends.mockRejectedValue(new Error('down'))

    expect(await getAppFriendsFor(USER)).toEqual({ error: READ_FAILED })
  })
})

describe('the writes', () => {
  it('accepts a request', async () => {
    writes.acceptFriendRequestFor.mockResolvedValue({ data: {} })

    expect(await acceptAppFriendRequestFor(USER, ID_1)).toEqual({ data: { outcome: 'accepted' } })
    expect(writes.acceptFriendRequestFor).toHaveBeenCalledWith(USER, ID_1)
  })

  it('answers `unchanged` for a request to them that was accepted before', async () => {
    writes.acceptFriendRequestFor.mockResolvedValue({ error: REQUEST_NOT_FOUND })
    acceptedBefore.mockResolvedValue([{ id: ID_1 }])

    expect(await acceptAppFriendRequestFor(USER, ID_1)).toEqual({ data: { outcome: 'unchanged' } })
  })

  it('answers not found for any other request', async () => {
    writes.acceptFriendRequestFor.mockResolvedValue({ error: REQUEST_NOT_FOUND })

    expect(await acceptAppFriendRequestFor(USER, ID_1)).toEqual({ refusal: 'not_found' })
  })

  it.each([
    ['declined', declineAppFriendRequestFor, writes.declineFriendRequestFor, REQUEST_NOT_FOUND],
    ['removed', removeAppFriendFor, writes.removeFriendFor, FRIENDSHIP_NOT_FOUND],
  ])('answers %s, and not found the second time', async (outcome, run, write, refusal) => {
    write.mockResolvedValueOnce({ data: { success: true } })
    write.mockResolvedValueOnce({ error: refusal })

    expect(await run(USER, ID_1)).toEqual({ data: { outcome } })
    expect(await run(USER, ID_1)).toEqual({ refusal: 'not_found' })
    expect(write).toHaveBeenCalledWith(USER, ID_1)
  })

  it.each([
    ['accept', acceptAppFriendRequestFor, writes.acceptFriendRequestFor],
    ['decline', declineAppFriendRequestFor, writes.declineFriendRequestFor],
    ['remove', removeAppFriendFor, writes.removeFriendFor],
  ])('%s answers not found for a malformed id and writes nothing', async (_, run, write) => {
    expect(await run(USER, 'nope')).toEqual({ refusal: 'not_found' })
    expect(write).not.toHaveBeenCalled()
  })
})
