'use server'
import { revalidatePath } from 'next/cache'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { eq, and, isNull, gt, asc, desc, sql } from 'drizzle-orm'
import { getConversationMessages, type ConversationMessage } from '@/server/queries/conversations'
import { modelTierSchema, type ModelTier } from '@/lib/chat/model-tiers'

export type ConversationType = 'check_in' | 'general'

interface ConversationId {
  readonly id: string
}
interface LatestConversation {
  readonly id: string
  readonly title: string | null
  readonly model: ModelTier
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

function thirtyDaysFromNow(): Date {
  const d = new Date()
  d.setDate(d.getDate() + 30)
  return d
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
      expiresAt: thirtyDaysFromNow(),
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
    .set({ expiresAt: thirtyDaysFromNow(), updatedAt: new Date() })
    .where(eq(conversations.id, unused.id))
  return { id: unused.id }
}

export async function deleteConversation(conversationId: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row) throw new Error('NotFound')
  if (row.userId !== session.user.id) throw new Error('Forbidden')

  await db
    .update(conversations)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(eq(conversations.id, conversationId))
}

export async function setConversationTitle(conversationId: string, title: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row) return
  if (row.userId !== session.user.id) throw new Error('Forbidden')
  if (row.title !== null) return

  await db
    .update(conversations)
    .set({ title, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId))
  // The list on Reflections otherwise keeps a just-started chat as "Untitled"
  // until a reload (#251).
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

export async function bumpConversationExpiry(conversationId: string): Promise<void> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId))

  if (!row || row.userId !== session.user.id) return // silent — called from AI pipeline

  await db
    .update(conversations)
    .set({ expiresAt: thirtyDaysFromNow(), updatedAt: new Date() })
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

  return rows[0] ?? null
}

// getConversationMessages (src/server/queries/conversations.ts) performs no
// auth or ownership check itself, so this wrapper enforces both before
// delegating — mirrors the guard pattern used by deleteConversation above.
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
