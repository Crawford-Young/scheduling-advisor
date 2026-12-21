import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { and, asc, desc, eq, gte, isNull, ne, sql, type SQL } from 'drizzle-orm'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import type { NewestTurn } from '@/lib/chat/reply-pending'
import { tokenBalanceOf } from '@/server/queries/tokens'

/** What a resent user turn finds stored: see `readResentTurn`. */
export type ResentTurn = 'stored' | 'answered' | 'unstored'

// The newest row, and the one before it: a reply's own user turn.
const RESENT_TURN_ROWS = 2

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
 * What a resent user turn finds stored (#334, #353, cybond-specs#48), from
 * the two newest rows of the user's own live conversation:
 * - `stored`: the newest row is this user turn, which a request whose turn
 *   failed or was refused already stored; a Retry runs it without storing it again.
 * - `answered`: the newest row is a reply, right after this user turn. Its
 *   turn has ended answered (one reply row per turn), so a Retry would ask
 *   the same question twice and charge twice.
 * "This user turn" is its text and, when the client sent the turn's own id
 * (`turnId`, #885), the row's `client_message_id` too (#878): an identical,
 * earlier question leaves this one `unstored` (its own send failed before it
 * was stored), so it is stored with its own client id and its reply follows
 * it. Migration 0056 copied each older user row's id (the client's, since
 * #885) into that column; the fallback to the row id is for a user row the
 * pre-#878 code still stores while 0056 is applied ahead of its deploy. With no id (a tab
 * from before #885) the text alone decides, as before: never charged twice.
 * - `unstored`: anything else; the turn is new.
 * Newest by created_at, as the route's history read and the replay order both
 * take it. Cut-off markers are skipped as the history read skips them (#894):
 * a cut turn's Retry finds its question `stored` and runs it.
 * Plain server module: the caller passes the userId it got from auth().
 */
export async function readResentTurn(
  userId: string,
  conversationId: string,
  content: string,
  turnId?: string,
): Promise<ResentTurn> {
  const [newest, before] = await db
    .select({
      id: messages.id,
      clientMessageId: messages.clientMessageId,
      role: messages.role,
      content: messages.content,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(ownLiveConversation(userId, conversationId), ne(messages.role, CUT_OFF_ROLE)))
    .orderBy(desc(messages.createdAt))
    .limit(RESENT_TURN_ROWS)
  // Text alone with no id; with one, the row must be stored under it too.
  const isThisTurn = (row: {
    readonly id: string
    readonly clientMessageId: string | null
    readonly content: unknown
  }): boolean =>
    row.content === content && (turnId === undefined || (row.clientMessageId ?? row.id) === turnId)
  if (newest?.role === 'user') return isThisTurn(newest) ? 'stored' : 'unstored'
  const answered = newest?.role === 'assistant' && before?.role === 'user' && isThisTurn(before)
  return answered ? 'answered' : 'unstored'
}

/**
 * Stores a user turn under the client's own id for it (#878), insert-first:
 * true when it stored, false when the conversation already holds a row under
 * that id (`messages_conversation_client_message_id_idx`), so a resend, a
 * second tab or two POSTs at once store, run and charge one turn. Never a
 * read-then-write. A turn with no client id (a tab from before #885) stores
 * with none, as before. The row keeps a server id of its own: the client's
 * id is a key within this conversation only. Plain server module: the caller
 * has already bound `conversationId` to the user it got from auth().
 */
export async function storeUserTurn(
  conversationId: string,
  content: string,
  clientMessageId?: string,
): Promise<boolean> {
  const stored = await db
    .insert(messages)
    .values({ conversationId, role: 'user', content, clientMessageId: clientMessageId ?? null })
    .onConflictDoNothing({ target: [messages.conversationId, messages.clientMessageId] })
    .returning({ id: messages.id })
  return stored.length > 0
}

/** A stored `messages` row, as the history read returns it. */
export type StoredMessage = typeof messages.$inferSelect

/**
 * The turns a new turn replays, oldest first: every row from the oldest of the
 * conversation's newest `limit` rows with text on. Only rows with text count
 * toward the limit (#898), so a charged tool-only turn's empty reply row takes
 * no slot; it is still read inside the window, where it is the reply between
 * two same-text user turns that keeps both (#396). A cut-off marker (#894) is
 * no turn: never read, never counted. `content` is a json column, so its text
 * is read with `#>> '{}'` (json has no `<>`); a structured legacy row counts
 * as text here, and replay normalizes it. Plain server module: the caller has
 * already bound `conversationId` to the user it got from auth().
 */
export async function readReplayHistory(
  conversationId: string,
  limit: number,
): Promise<StoredMessage[]> {
  const replayable = and(
    eq(messages.conversationId, conversationId),
    ne(messages.role, CUT_OFF_ROLE),
  )
  const withText = and(replayable, sql`${messages.content} #>> '{}' <> ''`)
  const newestWithText = sql`select ${messages.createdAt} as created_at from ${messages} where ${withText} order by ${messages.createdAt} desc limit ${limit}`
  const windowStart = sql`(select min(window_rows.created_at) from (${newestWithText}) as window_rows)`
  return db
    .select()
    .from(messages)
    .where(and(replayable, gte(messages.createdAt, windowStart)))
    .orderBy(asc(messages.createdAt))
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
  const [newest] = await newestTurnRow(userId, conversationId)
  return newest
}

// getNewestTurn's read, not yet run: alone, or as a subquery.
function newestTurnRow(userId: string, conversationId: string) {
  return db
    .select({ role: messages.role, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(ownLiveConversation(userId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(1)
}

/** The chat page's reload read: the newest turn beside the user's balance. */
export interface NewestTurnAndBalance {
  readonly newestTurn: NewestTurn | undefined
  readonly tokenBalance: number
}

/**
 * The newest turn of the user's own live conversation (as getNewestTurn) and
 * their token balance, in ONE statement, so from one snapshot (#871): a reply
 * and its charge, written in one transaction, are seen together or not at
 * all. Two reads could straddle that commit, and a page reloaded mid-reply
 * would show the reply beside the balance from before its charge. Plain server
 * module: the userId is the one the caller got from auth().
 */
export async function getNewestTurnAndBalance(
  userId: string,
  conversationId: string,
): Promise<NewestTurnAndBalance> {
  const newest = newestTurnRow(userId, conversationId).as('newest')
  const [row] = await db
    .select({
      tokenBalance: tokenBalanceOf(userId),
      newestTurn: { role: newest.role, createdAt: newest.createdAt },
    })
    .from(sql`(select 1) as "one"`)
    .leftJoin(newest, sql`true`)
  return { newestTurn: row?.newestTurn ?? undefined, tokenBalance: Number(row?.tokenBalance) || 0 }
}
