'use server'
import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { eq, and, isNull, gt, asc, desc, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getConversationMessages, type ConversationMessage } from '@/server/queries/conversations'
import { conversationExpiryFromNow } from '@/server/queries/conversation-expiry'
import { getNewestTurn } from '@/server/queries/chat-turns'
import { getChatTurnInFlight } from '@/server/chat-turn-lock'
import { isReplyPending } from '@/lib/chat/reply-pending'
import { modelTierSchema, type ModelTier } from '@/lib/chat/model-tiers'

export type ConversationType = 'check_in' | 'general'

interface ConversationId {
  readonly id: string
}
interface LatestConversation {
  readonly id: string
  readonly title: string | null
  readonly model: ModelTier
  /** Cy is still generating the reply to its newest user turn (#899, #872). */
  readonly replyPending: boolean
}

// `conversations.id` is a Postgres uuid: any other id names no conversation.
const conversationIdSchema = z.guid()

/**
 * cybond-specs#48 for the popup (#899, #872): whether the caller's reply in
 * this conversation is still being generated, by the chat page's own rule and
 * signal. The lock is read first, on its own, as the page reads it: a turn
 * that ends between the two reads then shows its reply (the caller reads the
 * messages after this), never a lone user turn read as not pending.
 */
async function readReplyPending(userId: string, conversationId: string): Promise<boolean> {
  const inFlightConversation = await getChatTurnInFlight(userId)
  const newestTurn = await getNewestTurn(userId, conversationId)
  return isReplyPending(newestTurn, inFlightConversation === conversationId, new Date())
}

function checkInTitle(): string {
  return (
    new Date().toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    }) + ' daily check-in'
  )
}

async function insertConversation(
  userId: string,
  type: ConversationType,
  model?: ModelTier,
): Promise<ConversationId> {
  const rows = await db
    .insert(conversations)
    .values({
      userId,
      type,
      title: type === 'check_in' ? checkInTitle() : null,
      expiresAt: conversationExpiryFromNow(),
      ...(model ? { model } : {}),
    })
    .returning()

  const row = rows[0]
  if (!row) throw new Error('Insert failed')
  return { id: row.id }
}

export async function createConversation(
  type: ConversationType,
  model?: ModelTier,
): Promise<ConversationId> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  return insertConversation(session.user.id, type, model)
}

/**
 * "New conversation" on Reflections: the caller's general conversation that has
 * no message yet, or a new one when there is none. Repeated taps therefore add
 * no rows, and the chat has its own `/chat/<id>` address from the start. Two
 * taps racing each other can both insert (neon-http has no transactions); the
 * next tap reuses one of the two.
 */
export async function openNewConversation(): Promise<ConversationId> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  const userId = session.user.id

  const [unused] = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.userId, userId),
        eq(conversations.type, 'general'),
        isNull(conversations.title),
        isNull(conversations.deletedAt),
        gt(conversations.expiresAt, new Date()),
        sql`not exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id})`,
      ),
    )
    // Oldest first, so the pick stays put when a later empty row appears.
    .orderBy(asc(conversations.createdAt))
    .limit(1)

  if (!unused) return insertConversation(userId, 'general')

  // Reopened, so it lives a full term again rather than expiring under the user.
  await db
    .update(conversations)
    .set({ expiresAt: conversationExpiryFromNow(), updatedAt: new Date() })
    .where(eq(conversations.id, unused.id))
  return { id: unused.id }
}

interface DeleteConversationResult {
  readonly error?: 'unauthorized' | 'invalid' | 'not_found'
}

/**
 * Soft-deletes the caller's conversation. A client-callable endpoint: the id is
 * validated, identity comes from `auth()` only, and the update is owner-bound,
 * so another user's conversation matches no row and reads exactly as missing.
 */
export async function deleteConversation(
  conversationId: string,
): Promise<DeleteConversationResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'unauthorized' }
  const parsedId = conversationIdSchema.safeParse(conversationId)
  if (!parsedId.success) return { error: 'invalid' }

  const deleted = await db
    .update(conversations)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(conversations.id, parsedId.data), eq(conversations.userId, session.user.id)))
    .returning({ id: conversations.id })

  return deleted.length === 0 ? { error: 'not_found' } : {}
}

export async function setConversationTitle(conversationId: string, title: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row) return
  if (row.userId !== session.user.id) throw new Error('Forbidden')

  if (row.title === null) {
    await db
      .update(conversations)
      .set({ title, updatedAt: new Date() })
      .where(eq(conversations.id, conversationId))
  }
  // The list on Reflections otherwise keeps a just-started chat as "Untitled"
  // until a reload (#251). It revalidates even when the chat route titled the
  // conversation first at the end of its turn (#237).
  revalidatePath('/reflections')
}

export async function setConversationModel(
  conversationId: string,
  model: ModelTier,
): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const parsedModel = modelTierSchema.parse(model)

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row) return
  if (row.userId !== session.user.id) throw new Error('Forbidden')

  await db
    .update(conversations)
    .set({ model: parsedModel, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId))
}

export async function getLatestConversation(): Promise<LatestConversation | null> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const rows = await db
    .select({ id: conversations.id, title: conversations.title, model: conversations.model })
    .from(conversations)
    .where(
      and(
        eq(conversations.userId, session.user.id),
        isNull(conversations.deletedAt),
        gt(conversations.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(1)

  const latest = rows[0]
  if (!latest) return null
  return { ...latest, replyPending: await readReplyPending(session.user.id, latest.id) }
}

/**
 * What the popup polls while it waits for a reply after a reload (#899,
 * #872): whether the caller's reply in this conversation is still pending.
 * Owner-bound through the session's user: another user's conversation has no
 * rows for the caller and reads as not pending.
 */
export async function getReplyPendingAction(conversationId: string): Promise<boolean> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')
  if (!conversationIdSchema.safeParse(conversationId).success) return false

  return readReplyPending(session.user.id, conversationId)
}

// getConversationMessages (src/server/queries/conversations.ts) performs no
// auth or ownership check itself, so this wrapper enforces both before
// delegating.
export async function getConversationMessagesAction(
  conversationId: string,
): Promise<ConversationMessage[]> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row) throw new Error('NotFound')
  if (row.userId !== session.user.id) throw new Error('Forbidden')

  return getConversationMessages(conversationId)
}
