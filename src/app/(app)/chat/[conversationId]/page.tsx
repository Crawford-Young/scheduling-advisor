import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { notFound } from 'next/navigation'
import { db } from '@/db'
import { conversations } from '@/db/schema'
import { eq, and, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { getConversationMessages, listConversationTitles } from '@/server/queries/conversations'
import { getNewestTurnAndBalance } from '@/server/queries/chat-turns'
import { getChatTurnInFlight } from '@/server/chat-turn-lock'
import { isReplyPending } from '@/lib/chat/reply-pending'
import { getActiveSignupDeal } from '@/server/promotions'
import { getDayReflection } from '@/server/queries/day-reflection'
import { buildReflectionPrompt } from '@/lib/day-check-in'
import { FreshChat } from '@/components/chat/fresh-chat'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'
import ChatConversationLoading from '../loading'
import React from 'react'

/**
 * `conversations.id` is a Postgres uuid: an id outside its 8-4-4-4-12 hex shape (a typo, the
 * retired `/chat/new`) is not found before the query, so it never reaches the database.
 */
const conversationIdSchema = z.guid()

interface PageProps {
  readonly params: Promise<{ conversationId: string }>
  readonly searchParams: Promise<{ seed?: string | string[] }>
}

/**
 * The day reflection (cybond-specs#29) for an empty check-in chat opened with
 * `?seed=day`: built on the server from the caller's own day, put in the
 * composer as plain text, and sent (and paid for) only by the user.
 */
async function dayPrefill(
  seed: string | string[] | undefined,
  type: string,
  messageCount: number,
): Promise<string | undefined> {
  if (seed !== 'day' || type !== 'check_in' || messageCount > 0) return undefined
  const reflection = await getDayReflection()
  return reflection === null ? undefined : buildReflectionPrompt(reflection)
}

export default async function ChatPage({
  params,
  searchParams,
}: PageProps): Promise<React.JSX.Element> {
  const { conversationId } = await params
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt(`/chat/${conversationId}`)

  if (!conversationIdSchema.safeParse(conversationId).success) notFound()

  const [conversation] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.userId, session.user.id),
        isNull(conversations.deletedAt),
      ),
    )

  if (!conversation) notFound()

  // The lock is read first, on its own (#48 review): a turn that ends between
  // the two reads then shows its reply in the messages, and is never missed by
  // a message read that ran before it landed and a lock read that ran after it
  // was freed. That miss would show a lone user turn with no reply coming.
  const inFlightConversation = await getChatTurnInFlight(session.user.id)
  // The newest turn and the balance are one read, so one snapshot (#871): a
  // reply that lands mid-load is shown with its charge, or neither is.
  const [initialMessages, signupDeal, { newestTurn, tokenBalance }, listed] = await Promise.all([
    getConversationMessages(conversationId),
    getActiveSignupDeal(),
    getNewestTurnAndBalance(session.user.id, conversationId),
    // The conversation list beside the chat (#801): the caller's own rows only.
    listConversationTitles(session.user.id),
  ])
  // cybond-specs#48: a reload mid-reply. The turn runs on at the server; the
  // layout shows Cy still replying and re-reads the page until the reply lands.
  const replyPending = isReplyPending(newestTurn, inFlightConversation === conversationId)
  const { seed } = await searchParams
  const prefill = await dayPrefill(seed, conversation.type, initialMessages.length)

  return (
    // Keyed by the conversation, so a switch remounts the layout and none of
    // its state (the reply it awaits, the title, the model) carries over. The id
    // is new on every render here, so the browser can tell a kept payload.
    <FreshChat
      key={conversation.id}
      payloadId={crypto.randomUUID()}
      skeleton={<ChatConversationLoading />}
    >
      <FullPageChatLayout
        conversation={{
          id: conversation.id,
          type: conversation.type,
          model: conversation.model,
          title: conversation.title,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          lastMessagePreview: '',
        }}
        initialMessages={initialMessages}
        tokenBalance={tokenBalance}
        signupDeal={signupDeal}
        prefill={prefill}
        replyPending={replyPending}
        conversations={listed}
      />
    </FreshChat>
  )
}
