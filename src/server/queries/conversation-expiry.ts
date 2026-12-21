import { db } from '@/db'
import { conversations } from '@/db/schema'
import { and, eq, sql } from 'drizzle-orm'

/** How long a conversation lives after it is opened or last used. */
export const CONVERSATION_TTL_DAYS = 30

export function conversationExpiryFromNow(): Date {
  const d = new Date()
  d.setDate(d.getDate() + CONVERSATION_TTL_DAYS)
  return d
}

/**
 * Push a conversation's expiry out after a chat turn (#680), and title it with
 * `title` when it has none (#237: a chat left while its first reply streams
 * never runs the client's title save). Plain server module, never 'use server'
 * and never client-reachable: the chat route passes the userId it got from
 * auth(), so nothing re-derives identity inside after(). One conditional
 * UPDATE bound to the owner: a foreign or missing conversation matches no
 * row, silently.
 */
export async function bumpConversationExpiryForUser(
  userId: string,
  conversationId: string,
  title: string,
): Promise<void> {
  await db
    .update(conversations)
    .set({
      expiresAt: conversationExpiryFromNow(),
      updatedAt: sql`now()`,
      title: sql`coalesce(${conversations.title}, ${title})`,
    })
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
}
