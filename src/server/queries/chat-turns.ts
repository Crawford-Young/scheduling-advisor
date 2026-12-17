import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { and, desc, eq, isNull, type SQL } from 'drizzle-orm'
import type { NewestTurn } from '@/lib/chat/reply-pending'

// The user's own live conversation: owner-bound by the userId the caller got
// from auth(), never by a client value. Shared by both reads below.
function ownLiveConversation(userId: string, conversationId: string): SQL | undefined {
  return and(
    eq(messages.conversationId, conversationId),
    eq(conversations.userId, userId),
    isNull(conversations.deletedAt),
  )
}

/**
 * Whether the newest stored row of the user's own live conversation is a user
 * turn with exactly this text. A chat Retry resends the trailing user turn,
 * which the first request already stored (#334, #353). Newest by created_at,
 * as the route's history read and the replay order both take it. Plain
 * server module: the caller passes the userId it got from auth().
 */
export async function isStoredTrailingUserTurn(
  userId: string,
  conversationId: string,
  content: string,
): Promise<boolean> {
  const [newest] = await db
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(ownLiveConversation(userId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(1)
  return newest?.role === 'user' && newest.content === content
}

/**
 * The newest stored row of the user's own live conversation: its role and
 * when it was stored, never its text. The chat page reads it to tell a reply
 * still being generated after a reload (cybond-specs#48). Undefined when the
 * conversation has no rows or is not the caller's.
 */
export async function getNewestTurn(
  userId: string,
  conversationId: string,
): Promise<NewestTurn | undefined> {
  const [newest] = await db
    .select({ role: messages.role, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(ownLiveConversation(userId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(1)
  return newest
}
