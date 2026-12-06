import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { getLatestConversation } from '@/server/actions/conversations'
import { getTokenBalance } from '@/server/queries/tokens'
import { getActiveSignupDeal } from '@/server/promotions'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'
import React from 'react'

/**
 * The Cy tab. Resumes the most recent conversation, like the chat popup does;
 * with none yet it opens a fresh chat that creates its row on the first
 * message, so a plain GET never writes. Past conversations sit one tap away
 * behind the chat header's Reflections button.
 */
export default async function ChatIndexPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const latest = await getLatestConversation()
  if (latest) redirect(`/chat/${latest.id}`)

  const [tokenBalance, signupDeal] = await Promise.all([
    getTokenBalance(session.user.id),
    getActiveSignupDeal(),
  ])
  return (
    <FullPageChatLayout
      conversation={null}
      initialMessages={[]}
      tokenBalance={tokenBalance}
      signupDeal={signupDeal}
    />
  )
}
