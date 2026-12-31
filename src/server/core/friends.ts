import { revalidatePath } from 'next/cache'
import { and, eq, or } from 'drizzle-orm'
import { db } from '@/db'
import { friendships } from '@/db/schema'
import { FRIENDSHIP_NOT_FOUND, REQUEST_NOT_FOUND } from '@/lib/friendship-refusals'
import type { FriendshipRow } from '@/server/queries/friends'

// The friendship writes the web actions and the phone app's API share
// (docs/agents/mcp-core.md). A PLAIN module, never 'use server' and never
// client-reachable: each function takes the caller's `userId` as an argument,
// so it must only be called with an id already derived from a verified
// identity. The friendship id is the caller's to choose, so every statement
// binds `userId` as well, and a row they are not in matches nothing.

const FRIENDS_PATH = '/friends'

interface Saved {
  readonly data: FriendshipRow
}
interface Deleted {
  readonly data: { readonly success: boolean }
}
interface Refused {
  readonly error: string
}

/** Accepts a pending request sent to `userId`. */
export async function acceptFriendRequestFor(
  userId: string,
  friendshipId: string,
): Promise<Saved | Refused> {
  const [row] = await db
    .update(friendships)
    .set({ status: 'accepted', respondedAt: new Date() })
    .where(
      and(
        eq(friendships.id, friendshipId),
        eq(friendships.addresseeId, userId),
        eq(friendships.status, 'pending'),
      ),
    )
    .returning()
  if (row === undefined) return { error: REQUEST_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: row }
}

/** Deletes a pending request sent to `userId`. */
export async function declineFriendRequestFor(
  userId: string,
  friendshipId: string,
): Promise<Deleted | Refused> {
  const [row] = await db
    .delete(friendships)
    .where(
      and(
        eq(friendships.id, friendshipId),
        eq(friendships.addresseeId, userId),
        eq(friendships.status, 'pending'),
      ),
    )
    .returning()
  if (row === undefined) return { error: REQUEST_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: { success: true } }
}

/** Deletes an accepted friendship `userId` is part of, whoever asked for it. */
export async function removeFriendFor(
  userId: string,
  friendshipId: string,
): Promise<Deleted | Refused> {
  const [row] = await db
    .delete(friendships)
    .where(
      and(
        eq(friendships.id, friendshipId),
        eq(friendships.status, 'accepted'),
        or(eq(friendships.requesterId, userId), eq(friendships.addresseeId, userId)),
      ),
    )
    .returning()
  if (row === undefined) return { error: FRIENDSHIP_NOT_FOUND }
  revalidatePath(FRIENDS_PATH)
  return { data: { success: true } }
}
