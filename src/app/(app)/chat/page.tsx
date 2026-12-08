import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { listRecentConversations } from '@/server/queries/conversations'
import { getTokenBalance } from '@/server/queries/tokens'
import { getActiveSignupDeal } from '@/server/promotions'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'
import { RecentConversations } from '@/components/chat/recent-conversations'
import React from 'react'

// Enough to pick up where you left off; the rest is behind "All reflections".
const RECENT_CONVERSATION_LIMIT = 5

/**
 * The general /chat page (URL only). It never opens a past conversation by itself
 * (owner ruling): it is a fresh chat that creates its row on the first message,
 * so a plain GET never writes, with the recent conversations listed under the
 * greeting, each one tap from its own `/chat/<id>`.
 */
export default async function ChatIndexPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const [recent, tokenBalance, signupDeal] = await Promise.all([
    listRecentConversations(RECENT_CONVERSATION_LIMIT),
    getTokenBalance(session.user.id),
    getActiveSignupDeal(),
  ])
  return (
    <FullPageChatLayout
      conversation={null}
      initialMessages={[]}
      tokenBalance={tokenBalance}
      signupDeal={signupDeal}
      emptyState={<RecentConversations conversations={recent} />}
    />
  )
}
