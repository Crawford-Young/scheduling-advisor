'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { friendships } from '@/db/schema'
import { and, eq, or } from 'drizzle-orm'
import {
  ALREADY_CONNECTED,
  FRIENDSHIP_NOT_FOUND,
  REQUEST_NOT_FOUND,
} from '@/lib/friendship-refusals'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { sendFriendRequestSchema, friendshipTargetSchema } from '@/lib/schemas/friends'
import { getFriendshipBetween, type FriendshipRow } from '@/server/queries/friends'

interface FriendshipSaved {
  readonly data: FriendshipRow
}
interface FriendshipDeleted {
  readonly data: { readonly success: boolean }
}
interface Failure {
  readonly error: unknown
}
type FriendActionResult = FriendshipSaved | Failure
type FriendDeleteResult = FriendshipDeleted | Failure

const FRIENDS_PATH = '/friends'

// THREAT MODEL: every export here is a client-callable POST endpoint.
// Identity ALWAYS derives from auth() inside the function — the only
// client-supplied ids are the addressee (send) and the friendship row id,
// and every mutation's SQL predicate re-binds the caller's session id.

export async function sendFriendRequest(input: unknown): Promise<FriendActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Rate limited' }

  const parsed = sendFriendRequestSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const userId = session.user.id
  const { addresseeId } = parsed.data

  if (addresseeId === userId) return { error: 'Cannot friend yourself' }

  const existing = await getFriendshipBetween(userId, addresseeId)
  if (existing !== null) return { error: ALREADY_CONNECTED }

  try {
    const [row] = await db
      .insert(friendships)
      .values({ requesterId: userId, addresseeId })
      .returning()
    revalidatePath(FRIENDS_PATH)
    return { data: row as FriendshipRow }
  } catch (error) {
    logger.error({ error }, 'sendFriendRequest failed')
    return { error: 'Failed to send friend request' }
  }
}

export async function acceptFriendRequest(input: unknown): Promise<FriendActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Rate limited' }

  const parsed = friendshipTargetSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [row] = await db
    .update(friendships)
    .set({ status: 'accepted', respondedAt: new Date() })
    .where(
      and(
        eq(friendships.id, parsed.data.friendshipId),
        eq(friendships.addresseeId, session.user.id),
        eq(friendships.status, 'pending'),
      ),
    )
    .returning()
  if (row === undefined) return { error: REQUEST_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: row }
}

export async function declineFriendRequest(input: unknown): Promise<FriendDeleteResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Rate limited' }

  const parsed = friendshipTargetSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [row] = await db
    .delete(friendships)
    .where(
      and(
        eq(friendships.id, parsed.data.friendshipId),
        eq(friendships.addresseeId, session.user.id),
        eq(friendships.status, 'pending'),
      ),
    )
    .returning()
  if (row === undefined) return { error: REQUEST_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: { success: true } }
}

export async function cancelFriendRequest(input: unknown): Promise<FriendDeleteResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Rate limited' }

  const parsed = friendshipTargetSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [row] = await db
    .delete(friendships)
    .where(
      and(
        eq(friendships.id, parsed.data.friendshipId),
        eq(friendships.requesterId, session.user.id),
        eq(friendships.status, 'pending'),
      ),
    )
    .returning()
  if (row === undefined) return { error: REQUEST_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: { success: true } }
}

export async function removeFriend(input: unknown): Promise<FriendDeleteResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Rate limited' }

  const parsed = friendshipTargetSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const [row] = await db
    .delete(friendships)
    .where(
      and(
        eq(friendships.id, parsed.data.friendshipId),
        eq(friendships.status, 'accepted'),
        or(
          eq(friendships.requesterId, session.user.id),
          eq(friendships.addresseeId, session.user.id),
        ),
      ),
    )
    .returning()
  if (row === undefined) return { error: FRIENDSHIP_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: { success: true } }
}
