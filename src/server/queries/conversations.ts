import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import {
  eq,
  and,
  or,
  isNull,
  getTableColumns,
  gt,
  desc,
  asc,
  notInArray,
  sql,
  type SQL,
} from 'drizzle-orm'
import { CONFIRMED_SIGNAL_PREFIX, DENY_SIGNAL, DENY_SIGNAL_PREFIX } from '@/lib/chat/card-signal'
import { CUT_OFF_ROLE, shownCutOffs } from '@/lib/chat/cut-off'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import type { ModelTier } from '@/lib/chat/model-tiers'
import { isWalkChat } from '@/server/queries/walk-chats'

export interface ConversationMessage {
  readonly id: string
  /** `cut_off`: a turn its deadline cut short, with no text (#894). */
  readonly role: 'user' | 'assistant' | typeof CUT_OFF_ROLE
  readonly content: string
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: 'text'; text: string } => p?.type === 'text')
      .map((p) => p.text)
      .join('')
  }
  return ''
}

export async function getConversationMessages(
  conversationId: string,
): Promise<ConversationMessage[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt))

  // A cut-off marker shows only while its turn is unanswered (#894). A user
  // turn replays under the client's own id for it (#878), so a Retry after a
  // reload resends the id it is stored under; reply and cut-off rows, which
  // have none, replay under their own. A user turn doubled by a Retry stored
  // before its dedupe fix shows once, under the newest row's id, so a Retry
  // resends the id the Retry check compares (#396).
  return dropAdjacentDuplicateUserTurns(
    shownCutOffs(rows.filter((row) => row.role !== SESSION_LINK_ROLE)).map((m) => ({
      id: m.clientMessageId ?? m.id,
      role: m.role as ConversationMessage['role'],
      content: extractTextContent(m.content),
    })),
  )
}

export interface ConversationRow {
  readonly id: string
  readonly type: 'check_in' | 'general'
  readonly model: ModelTier
  readonly title: string | null
  readonly createdAt: Date
  readonly updatedAt: Date
  readonly lastMessagePreview: string
  /** One session's walk-through (cybond-specs#5), which is a check-in chat too. */
  readonly walkThrough?: boolean
}

// What a preview may show. Not a cut-off marker (#894) or a session marker
// (cybond-specs#5), not the empty reply row of a charged tool-only turn
// (cybond-specs#48), not a card's signal line: the
// hidden confirm signal (#50) or a denial (cybond-specs#52). Any number of
// those can be newest, so the query leaves them out.
function seenIn(conversationId: string): SQL | undefined {
  const contentText = sql`coalesce(${messages.content} #>> '{}', '')`
  const signalLine = or(
    sql`starts_with(${contentText}, ${CONFIRMED_SIGNAL_PREFIX})`,
    sql`${contentText} = ${DENY_SIGNAL}`,
    sql`starts_with(${contentText}, ${DENY_SIGNAL_PREFIX})`,
  )
  return and(
    eq(messages.conversationId, conversationId),
    notInArray(messages.role, [CUT_OFF_ROLE, SESSION_LINK_ROLE]),
    sql`${contentText} <> ''`,
    sql`not (${messages.role} = 'user' and ${signalLine})`,
  )
}

/** The most conversations a list shows. */
const LISTED_CONVERSATIONS = 50

/** A user's listed conversations: live, unexpired and used. */
function listedConversationsOf(userId: string): SQL | undefined {
  return and(
    eq(conversations.userId, userId),
    isNull(conversations.deletedAt),
    gt(conversations.expiresAt, new Date()),
    // A chat opened and never used has no turn here (a walk-through has only its
    // session marker); its own URL still opens it.
    sql`exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id} and ${messages.role} <> ${SESSION_LINK_ROLE})`,
  )
}

export async function listConversations(): Promise<ConversationRow[]> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const rows = await db
    .select({ ...getTableColumns(conversations), walkThrough: isWalkChat() })
    .from(conversations)
    .where(listedConversationsOf(session.user.id))
    .orderBy(desc(conversations.updatedAt))
    .limit(LISTED_CONVERSATIONS)

  const result: ConversationRow[] = []

  for (const row of rows) {
    const [newest] = await db
      .select()
      .from(messages)
      .where(seenIn(row.id))
      .orderBy(desc(messages.createdAt))
      .limit(1)

    // '' when the newest content is not plain text.
    const preview = typeof newest?.content === 'string' ? newest.content.slice(0, 80) : ''

    result.push({
      id: row.id,
      type: row.type,
      model: row.model,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessagePreview: preview,
      walkThrough: row.walkThrough,
    })
  }

  return result
}

export interface ConversationTitle {
  readonly id: string
  readonly title: string | null
}

/**
 * The /chat conversation list (#801): the same rows as the Reflections list,
 * titles only, in one query. `userId` is the page's own `auth()` id; this is a
 * plain server module, never client-reachable.
 */
export async function listConversationTitles(userId: string): Promise<ConversationTitle[]> {
  return db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(listedConversationsOf(userId))
    .orderBy(desc(conversations.updatedAt))
    .limit(LISTED_CONVERSATIONS)
}
