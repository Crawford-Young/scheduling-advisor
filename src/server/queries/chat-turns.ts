import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { and, asc, desc, eq, gte, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { CARD_LINE_PREFIXES, isRecordOnlySignal } from '@/lib/chat/card-signal'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import type { HistoryWindow } from '@/lib/chat/request-parts'
import type { NewestTurn } from '@/lib/chat/reply-pending'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { tokenBalanceOf } from '@/server/queries/tokens'

/** What a resent user turn finds stored: see `readResentTurn`. */
export type ResentTurn = 'stored' | 'answered' | 'unstored'

// The newest row, and the one before it: a reply's own user turn.
const RESENT_TURN_ROWS = 2
/** The rows a resend looks through when lines that were only recorded may follow it. */
const RESENT_TURN_ROWS_PAST_LINES = 100

/** The marker rows, which are no turn: a cut-off (#894) and a walk-through's session (cybond-specs#5). */
const MARKER_ROLES = [CUT_OFF_ROLE, SESSION_LINK_ROLE]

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
 * take it. Marker rows are skipped as the history read skips them (#894):
 * a cut turn's Retry finds its question `stored` and runs it.
 * With `pastRecordedLines` the lines of answered cards that no reply follows
 * (`isRecordOnlySignal`) are skipped too, unless one is this turn.
 * Plain server module: the caller passes the userId it got from auth().
 */
export async function readResentTurn(
  userId: string,
  conversationId: string,
  content: string,
  turnId?: string,
  { pastRecordedLines = false }: { readonly pastRecordedLines?: boolean } = {},
): Promise<ResentTurn> {
  const rows = await db
    .select({
      id: messages.id,
      clientMessageId: messages.clientMessageId,
      role: messages.role,
      content: messages.content,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(ownLiveConversation(userId, conversationId), notInArray(messages.role, MARKER_ROLES)),
    )
    .orderBy(desc(messages.createdAt))
    .limit(pastRecordedLines ? RESENT_TURN_ROWS_PAST_LINES : RESENT_TURN_ROWS)
  // Text alone with no id; with one, the row must be stored under it too.
  const isThisTurn = (row: {
    readonly id: string
    readonly clientMessageId: string | null
    readonly content: unknown
  }): boolean =>
    row.content === content && (turnId === undefined || (row.clientMessageId ?? row.id) === turnId)
  const [newest, before] = pastRecordedLines
    ? rows.filter(
        (row) => row.role !== 'user' || !isRecordOnlySignal(String(row.content)) || isThisTurn(row),
      )
    : rows
  if (newest?.role === 'user') return isThisTurn(newest) ? 'stored' : 'unstored'
  const answered = newest?.role === 'assistant' && before?.role === 'user' && isThisTurn(before)
  return answered ? 'answered' : 'unstored'
}

/**
 * The text the caller's own live chat stored under the client's id `turnId`, or
 * null: a client that read it back worded otherwise (a declined card) resends
 * by id. `userId` comes from the verified caller.
 */
export async function readStoredTurnText(
  userId: string,
  conversationId: string,
  turnId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ content: messages.content })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        ownLiveConversation(userId, conversationId),
        eq(messages.role, 'user'),
        or(eq(messages.clientMessageId, turnId), eq(messages.id, turnId)),
      ),
    )
    .limit(1)
  return typeof row?.content === 'string' ? row.content : null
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
 * The turns a new turn replays, oldest first (#898, cybond-specs#52). Only
 * rows with text count: a charged tool-only turn's empty reply row takes no
 * slot, yet is still read inside the window, where it is the reply between two
 * same-text user turns that keeps both (#396). A marker row (`MARKER_ROLES`) is
 * no turn: never read, never counted.
 *
 * The window: with `n` text rows, the first `cut` are left out, where `cut` is
 * 0 while `n <= rows` and otherwise `ceil((n - rows) / block) * block`. The cut
 * moves only in whole blocks, so the replayed prefix stays byte-identical
 * turn after turn while a block fills, and the model provider's prompt cache
 * keeps hitting; a cut that moved every turn would change the first replayed
 * row each time and miss on every turn of a long chat. The window then opens
 * back on the newest question at or before the first kept row: a person's own
 * words, never a card line (a card line answers the turn before it) and never
 * a reply, so the replay starts as a turn did. With no such question it opens
 * on the first text row.
 *
 * One statement, one round trip: the window functions number the text rows
 * once and the outer read takes every row from the window's start on, so the
 * rows read stay bounded by the window (at most `rows + block` text rows plus
 * those before the anchor) however long the conversation grows. `content` is a
 * json column, so its text is read with `#>> '{}'` (json has no `<>`); a
 * structured legacy row counts as text here, and replay normalizes it. Plain
 * server module: the caller has already bound `conversationId` to the user it
 * got from auth().
 */
export async function readReplayHistory(
  conversationId: string,
  window: HistoryWindow,
): Promise<StoredMessage[]> {
  const replayable = and(
    eq(messages.conversationId, conversationId),
    notInArray(messages.role, MARKER_ROLES),
  )
  const withText = and(replayable, sql`${messages.content} #>> '{}' <> ''`)
  const textRows = sql`select ${messages.createdAt} as created_at, ${messages.role} as role, ${messages.content} #>> '{}' as line, row_number() over (order by ${messages.createdAt}) as idx, count(*) over () as total from ${messages} where ${withText}`
  // `idx` counts from 1, so `cut + 1` is the first row kept.
  const beforeCut = sql`text_rows.idx <= greatest(ceil((text_rows.total - ${window.rows})::numeric / ${window.block}), 0) * ${window.block} + 1`
  const [confirm, confirmed, deny] = CARD_LINE_PREFIXES
  const question = sql`text_rows.role = 'user' and not starts_with(text_rows.line, ${confirm}) and not starts_with(text_rows.line, ${confirmed}) and not starts_with(text_rows.line, ${deny})`
  const windowStart = sql`(select coalesce(max(text_rows.created_at) filter (where ${beforeCut} and ${question}), min(text_rows.created_at)) from (${textRows}) as text_rows)`
  return db
    .select()
    .from(messages)
    .where(and(replayable, gte(messages.createdAt, windowStart)))
    .orderBy(asc(messages.createdAt))
}

/**
 * The newest stored row of the user's own live conversation: its role
 * alone, never its text. The chat page reads it to tell a reply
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
    .select({ role: messages.role })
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
      newestTurn: { role: newest.role },
    })
    .from(sql`(select 1) as "one"`)
    .leftJoin(newest, sql`true`)
  return { newestTurn: row?.newestTurn ?? undefined, tokenBalance: Number(row?.tokenBalance) || 0 }
}
