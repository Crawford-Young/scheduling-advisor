import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { friendships } from '@/db/schema'
import {
  idSchema,
  type AcceptFriendResponse,
  type ApiFriend,
  type ApiFriendRequest,
  type ApiFriends,
  type DeclineFriendResponse,
  type RemoveFriendResponse,
} from '@/lib/api-v1/contract'
import {
  acceptFriendRequestFor,
  declineFriendRequestFor,
  removeFriendFor,
} from '@/server/core/friends'
import { SINGLE_ROW_LIMIT, guarded, type ReadResult } from '@/server/core/read-rows'
import { getFriends, getIncomingRequests, getOutgoingRequests } from '@/server/queries/friends'

// The phone app's friends core (docs/agents/api-v1.md). A PLAIN module, never
// 'use server' and never client-reachable: `userId` must come from a verified
// token. A friend's week is not read here: no core file reaches the profile
// queries (`src/server/api-v1/friend-week.ts` does). Every refusal is the same
// `not_found`, so an answer never tells a friendship the caller is not in from
// one that does not exist.

/** Sorts names the same on every server, letter case ignored. */
const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'accent' })

interface FriendRow extends ApiFriend {
  readonly userId: string
}

/** A person of a friends query, without their user id. */
export function toApiFriend({ friendshipId, username, name, image }: FriendRow): ApiFriend {
  return { friendshipId, username, name, image }
}

/** The order of two ids: what breaks a tie. */
export function byId(a: string, b: string): number {
  return a < b ? -1 : 1
}

function byShownName(a: FriendRow, b: FriendRow): number {
  const shown = ({ name, username }: FriendRow): string => name ?? username ?? ''
  return NAME_ORDER.compare(shown(a), shown(b)) || byId(a.friendshipId, b.friendshipId)
}

interface RequestRow extends FriendRow {
  readonly createdAt: Date
}

function toApiRequests(rows: readonly RequestRow[]): ApiFriendRequest[] {
  return [...rows]
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || byId(a.friendshipId, b.friendshipId),
    )
    .map((row) => ({ ...toApiFriend(row), requestedAt: row.createdAt.toISOString() }))
}

/** `userId`'s friends, and the requests waiting on either side. */
export async function getAppFriendsFor(userId: string): Promise<ReadResult<ApiFriends>> {
  return guarded('getAppFriends', userId, async () => {
    const [friends, incoming, outgoing] = await Promise.all([
      getFriends(userId),
      getIncomingRequests(userId),
      getOutgoingRequests(userId),
    ])
    return {
      data: {
        friends: [...friends].sort(byShownName).map(toApiFriend),
        incoming: toApiRequests(incoming),
        outgoing: toApiRequests(outgoing),
      },
    }
  })
}

interface Refused {
  readonly refusal: 'not_found'
}
interface Written<Answer> {
  readonly data: Answer
}
type FriendWriteResult<Answer> = Written<Answer> | Refused

const NOT_THEIRS: Refused = { refusal: 'not_found' }

/** True for a request to `userId` that is accepted by now. */
async function acceptedBefore(userId: string, friendshipId: string): Promise<boolean> {
  const rows = await db
    .select({ id: friendships.id })
    .from(friendships)
    .where(
      and(
        eq(friendships.id, friendshipId),
        eq(friendships.addresseeId, userId),
        eq(friendships.status, 'accepted'),
      ),
    )
    .limit(SINGLE_ROW_LIMIT)
  return rows.length > 0
}

/** Accepts a request to `userId`; one they accepted before is `unchanged`. */
export async function acceptAppFriendRequestFor(
  userId: string,
  friendshipId: string,
): Promise<FriendWriteResult<AcceptFriendResponse>> {
  if (!idSchema.safeParse(friendshipId).success) return NOT_THEIRS
  if ('data' in (await acceptFriendRequestFor(userId, friendshipId))) {
    return { data: { outcome: 'accepted' } }
  }
  return (await acceptedBefore(userId, friendshipId))
    ? { data: { outcome: 'unchanged' } }
    : NOT_THEIRS
}

/** Declines a request to `userId`. Nothing is left to know a repeat by. */
export async function declineAppFriendRequestFor(
  userId: string,
  friendshipId: string,
): Promise<FriendWriteResult<DeclineFriendResponse>> {
  if (!idSchema.safeParse(friendshipId).success) return NOT_THEIRS
  const result = await declineFriendRequestFor(userId, friendshipId)
  return 'data' in result ? { data: { outcome: 'declined' } } : NOT_THEIRS
}

/** Ends a friendship `userId` is part of. Nothing is left to know a repeat by. */
export async function removeAppFriendFor(
  userId: string,
  friendshipId: string,
): Promise<FriendWriteResult<RemoveFriendResponse>> {
  if (!idSchema.safeParse(friendshipId).success) return NOT_THEIRS
  const result = await removeFriendFor(userId, friendshipId)
  return 'data' in result ? { data: { outcome: 'removed' } } : NOT_THEIRS
}
