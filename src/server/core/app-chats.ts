import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { conversations } from '@/db/schema'
import type {
  ApiChat,
  ApiChatListItem,
  ApiChatMessage,
  ApiChats,
  CreateChatRequest,
  CreateChatResponse,
} from '@/lib/api-v1/contract'
import { chatPathIdSchema } from '@/lib/api-v1/contract'
import {
  isHiddenSignal,
  userBubbleText,
  deniedParts,
  CONFIRM_SIGNAL_PREFIX,
} from '@/lib/chat/card-signal'
import { CUT_OFF_NOTE, CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { savedCardLines } from '@/lib/chat/saved-card-lines'
import { NOT_FOUND } from '@/lib/refusals'
import { readReplyPending } from '@/server/chat-reply-pending'
import { guarded, type ReadResult } from '@/server/core/read-rows'
import { conversationExpiryFromNow } from '@/server/queries/conversation-expiry'
import {
  getConversationMessages,
  listUsedConversations,
  type ConversationMessage,
  type UsedConversation,
} from '@/server/queries/conversations'
import { isWalkChat } from '@/server/queries/walk-chats'

// The chats of the phone app's API (docs/agents/api-v1.md). Plain functions
// that take the caller's verified `userId`: never `'use server'`.

interface ChatCreated {
  readonly data: CreateChatResponse
}
interface ChatNotSaved {
  readonly refusal: 'not_saved'
}
export type CreateChatResult = ChatCreated | ChatNotSaved

interface LiveChat extends UsedConversation {
  /** The walk-through of a session: read here, gone on with on the website. */
  readonly walk: boolean
}

const ITEM_COLUMNS = {
  id: conversations.id,
  title: conversations.title,
  updatedAt: conversations.updatedAt,
}

function toItem({ id, title, updatedAt }: UsedConversation): ApiChatListItem {
  return { id, title, updatedAt: updatedAt.toISOString() }
}

/** The caller's own chat, not deleted. One past its expiry opens until it is swept, as on the website. */
async function liveChatRow(userId: string, chatId: string): Promise<LiveChat | undefined> {
  const [row] = await db
    .select({ ...ITEM_COLUMNS, walk: isWalkChat() })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, chatId),
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
      ),
    )
    .limit(1)
  return row
}

export async function listAppChatsFor(userId: string): Promise<ReadResult<ApiChats>> {
  return guarded<ApiChats>('listAppChatsFor', userId, async () => ({
    data: { chats: (await listUsedConversations(userId)).map(toItem) },
  }))
}

/**
 * The insert decides who gets the id, so of two requests at once one makes the
 * chat and the other reads it. Another person's id and the caller's own deleted
 * chat answer the same, so the answer tells nobody whose an id is.
 */
export async function createAppChatFor(
  userId: string,
  { id }: CreateChatRequest,
): Promise<CreateChatResult> {
  const [made] = await db
    .insert(conversations)
    .values({
      id,
      userId,
      type: 'general',
      title: null,
      expiresAt: conversationExpiryFromNow(),
    })
    .onConflictDoNothing({ target: conversations.id })
    .returning(ITEM_COLUMNS)
  const chat = made ?? (await liveChatRow(userId, id))
  return chat === undefined ? { refusal: 'not_saved' } : { data: { chat: toItem(chat) } }
}

/** The line of an answered card that asks Cy nothing: listed, it would read as a question with no reply. */
function isUnlisted(text: string): boolean {
  return (
    isHiddenSignal(text) ||
    text.startsWith(CONFIRM_SIGNAL_PREFIX) ||
    deniedParts(text)?.reason === ''
  )
}

/**
 * The messages as `ChatMessagesPanel` shows them after a reload, by the same
 * helpers, but for the lines of cards that ask nothing (`isUnlisted`).
 */
function shownMessages(stored: readonly ConversationMessage[]): ApiChatMessage[] {
  const cardLines = savedCardLines(
    stored.map(({ id, role, content }) => ({
      id,
      role: role === CUT_OFF_ROLE ? 'assistant' : role,
      parts: role === CUT_OFF_ROLE ? [] : [{ type: 'text', text: content }],
    })),
  )
  // Whether a listed message may still be sent again: a card's line after its reply ends that.
  let isAsked = true
  let isReplied = false
  return stored.flatMap(({ id, role, content }): ApiChatMessage[] => {
    // It offers to send a listed message again: after a card's line alone, it is left out.
    if (role === CUT_OFF_ROLE) return isAsked ? [{ id, role, text: CUT_OFF_NOTE }] : []
    if (role === 'user') {
      const isListed = !isUnlisted(content)
      isAsked = isListed || (isAsked && !isReplied)
      isReplied = false
      return isListed ? [{ id, role, text: userBubbleText(content) }] : []
    }
    isReplied = true
    const text = cardLines.get(id) ?? content
    return text === '' ? [] : [{ id, role, text }]
  })
}

export async function getAppChatFor(userId: string, chatId: unknown): Promise<ReadResult<ApiChat>> {
  const id = chatPathIdSchema.safeParse(chatId)
  if (!id.success) return { error: NOT_FOUND }

  return guarded<ApiChat>('getAppChatFor', userId, async () => {
    const [row, replyPending] = await Promise.all([
      liveChatRow(userId, id.data),
      readReplyPending(userId, id.data),
    ])
    if (row === undefined) return { error: NOT_FOUND }
    // Last, so a reply stored while the two above were read is in the answer.
    const stored = await getConversationMessages(row.id)
    return {
      data: { ...toItem(row), canSend: !row.walk, replyPending, messages: shownMessages(stored) },
    }
  })
}
