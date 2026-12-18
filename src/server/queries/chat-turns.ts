import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { and, desc, eq, isNull, ne, type SQL } from 'drizzle-orm'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import type { NewestTurn } from '@/lib/chat/reply-pending'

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
 * (`turnId`, #885), the row's id too: an identical, earlier question leaves
 * this one `unstored` (its own send failed before it was stored), so it is
 * stored under its own id and its reply follows it. With no id (a tab from
 * before #885) the text alone decides, as before: never charged twice.
 * - `unstored`: anything else; the turn is new.
 * Newest by created_at, as the route's history read and the replay order both
 * take it. Cut-off markers are skipped as the history read skips them (#894):
 * a cut turn's Retry finds its question `stored` and runs it. Plain server module: the caller passes the userId it got from auth().
 */
export async function readResentTurn(
  userId: string,
  conversationId: string,
  content: string,
  turnId?: string,
): Promise<ResentTurn> {
  const [newest, before] = await db
    .select({ id: messages.id, role: messages.role, content: messages.content })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(ownLiveConversation(userId, conversationId), ne(messages.role, CUT_OFF_ROLE)))
    .orderBy(desc(messages.createdAt))
    .limit(RESENT_TURN_ROWS)
  // Text alone with no id; with one, the row must be stored under it too.
  const isThisTurn = (row: { readonly id: string; readonly content: unknown }): boolean =>
    row.content === content && (turnId === undefined || row.id === turnId)
  if (newest?.role === 'user') return isThisTurn(newest) ? 'stored' : 'unstored'
  const answered = newest?.role === 'assistant' && before?.role === 'user' && isThisTurn(before)
  return answered ? 'answered' : 'unstored'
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
