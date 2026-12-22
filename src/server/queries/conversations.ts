import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, messages } from '@/db/schema'
import { eq, and, isNull, gt, desc, asc, ne, sql, type SQL } from 'drizzle-orm'
import { isHiddenSignal } from '@/lib/chat/card-signal'
import { CUT_OFF_ROLE, shownCutOffs } from '@/lib/chat/cut-off'
import { dropAdjacentDuplicateUserTurns } from '@/lib/chat/duplicate-turns'
import type { ModelTier } from '@/lib/chat/model-tiers'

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
    shownCutOffs(rows).map((m) => ({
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
}

// cybond-specs#48: a charged tool-only turn stores an empty reply row, always
// right after its user row. #50: that user row may be the hidden confirm signal.
// The newest three rows hold the newest text a person saw.
const PREVIEW_ROWS = 3

interface PreviewRow {
  readonly role: string
  readonly content: unknown
}

/**
 * The newest shown row's text (newest first), past an empty reply row and the
 * hidden confirm signal; '' when it is not plain text.
 */
function previewText(rows: readonly PreviewRow[]): string {
  const newest = rows.find(
    ({ role, content }) =>
      content !== '' &&
      !(role === 'user' && typeof content === 'string' && isHiddenSignal(content)),
  )?.content
  return typeof newest === 'string' ? newest : ''
}

/** The most conversations a list shows. */
const LISTED_CONVERSATIONS = 50

/** A user's listed conversations: live, unexpired and used. */
function listedConversationsOf(userId: string): SQL | undefined {
  return and(
    eq(conversations.userId, userId),
    isNull(conversations.deletedAt),
    gt(conversations.expiresAt, new Date()),
    // A chat opened and never used has no row here; its own URL still opens it.
    sql`exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id})`,
  )
}

export async function listConversations(): Promise<ConversationRow[]> {
  const session = await auth()
  if (!session?.user?.id) throw new Error('Unauthorized')

  const rows = await db
    .select()
    .from(conversations)
    .where(listedConversationsOf(session.user.id))
    .orderBy(desc(conversations.updatedAt))
    .limit(LISTED_CONVERSATIONS)

  const result: ConversationRow[] = []

  for (const row of rows) {
    const lastMsgs = await db
      .select()
      .from(messages)
      // A cut-off marker (#894) is no message: the preview reads past it.
      .where(and(eq(messages.conversationId, row.id), ne(messages.role, CUT_OFF_ROLE)))
      .orderBy(desc(messages.createdAt))
      .limit(PREVIEW_ROWS)

    const preview = previewText(lastMsgs).slice(0, 80)

    result.push({
      id: row.id,
      type: row.type,
      model: row.model,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessagePreview: preview,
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
