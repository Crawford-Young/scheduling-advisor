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
import { readWalkOfChat } from '@/server/session-walk'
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

/** The first line of a walk-through, waiting in the composer (cybond-specs#5). */
const WALK_OPENER = 'Walk me through it.'

/**
 * What an empty check-in chat finds in its composer, as plain text that only
 * the user sends (and pays for). `?seed=session` is a walk-through's first
 * line. `?seed=day` is the day reflection (cybond-specs#29), built on the
 * server from the caller's own day.
 */
async function seedPrefill(
  seed: string | string[] | undefined,
  type: string,
  messageCount: number,
): Promise<string | undefined> {
  if (type !== 'check_in' || messageCount > 0) return undefined
  if (seed === 'session') return WALK_OPENER
  if (seed !== 'day') return undefined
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
  const [initialMessages, signupDeal, { newestTurn, tokenBalance }, listed, walk] =
    await Promise.all([
      getConversationMessages(conversationId),
      getActiveSignupDeal(),
      getNewestTurnAndBalance(session.user.id, conversationId),
      // The conversation list beside the chat (#801): the caller's own rows only.
      listConversationTitles(session.user.id),
      // A walk-through (cybond-specs#5) says whether its session is checked in.
      conversation.type === 'check_in' ? readWalkOfChat(session.user.id, conversationId) : null,
    ])
  // cybond-specs#48: a reload mid-reply. The turn runs on at the server; the
  // layout shows Cy still replying and re-reads the page until the reply lands.
  const replyPending = isReplyPending(newestTurn, inFlightConversation === conversationId)
  const { seed } = await searchParams
  const prefill = await seedPrefill(seed, conversation.type, initialMessages.length)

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
        walk={walk ?? undefined}
      />
    </FreshChat>
  )
}
