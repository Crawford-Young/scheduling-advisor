import { db } from '@/db'
import { messages, tokenLedger } from '@/db/schema'
import { eq, sql, type SQL } from 'drizzle-orm'

// Weighted tokens per credit; a part of one is charged as a whole credit.
const TOKENS_PER_CREDIT = 1000

export async function getTokenBalance(userId: string): Promise<number> {
  const [row] = await db
    .select({ balance: sql<number>`COALESCE(SUM(${tokenLedger.amount}), 0)` })
    .from(tokenLedger)
    .where(eq(tokenLedger.userId, userId))
  return Number(row?.balance) || 0
}

/**
 * The user's balance as one scalar subquery, for a read that takes it in the
 * same statement (one snapshot) as something else: see getNewestTurnAndBalance
 * (#871). The userId is the one the caller got from auth().
 */
export function tokenBalanceOf(userId: string): SQL<number> {
  return sql<number>`(select coalesce(sum(${tokenLedger.amount}), 0) from ${tokenLedger} where ${tokenLedger.userId} = ${userId})`
}

/** A charged chat reply: its row, and the ids that make a repeat of its write a no-op. */
export interface ChargedReply {
  readonly conversationId: string
  readonly content: string
  /** The reply row's id, fixed for the turn. */
  readonly replyId: string
  /** The usage row's id, fixed for the turn. */
  readonly chargeId: string
}

/**
 * Stores a chat turn's reply row and charges its weighted tokens in ONE
 * `db.batch` (one Neon transaction, #871): both rows land or neither does.
 * Written apart, a page reloaded mid-reply could read the reply before its
 * charge, and a charge that failed, or a function stopped between the two,
 * left a stored reply that no Retry would ever charge (its Retry reads it as
 * answered). Both rows go in under the caller's ids and skip a conflict on
 * them, so repeating the write after one whose answer was lost stores and
 * charges nothing more. Rejects when the batch fails. Plain server module:
 * the caller passes the userId it got from auth() and has already bound
 * `conversationId` to that user.
 */
export async function storeChargedReply(
  userId: string,
  totalTokens: number,
  reply: ChargedReply,
): Promise<void> {
  const credits = Math.ceil(totalTokens / TOKENS_PER_CREDIT)
  await db.batch([
    db
      .insert(messages)
      .values({
        id: reply.replyId,
        conversationId: reply.conversationId,
        role: 'assistant',
        content: reply.content,
      })
      .onConflictDoNothing({ target: messages.id }),
    db
      .insert(tokenLedger)
      .values({ id: reply.chargeId, userId, type: 'usage', amount: -credits })
      .onConflictDoNothing({ target: tokenLedger.id }),
  ])
}
