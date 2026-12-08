import { auth } from '@/auth'
import { redirect } from 'next/navigation'
import { getTokenBalance } from '@/server/queries/tokens'
import { getActiveSignupDeal } from '@/server/promotions'
import { FullPageChatLayout } from '@/components/chat/full-page-chat-layout'
import React from 'react'

/**
 * The new chat that "New conversation" on Reflections opens (#251). A fresh
 * chat that creates its row on the first message, so a GET (or a tap that is
 * never followed by a message) writes nothing. The conversation list lives on
 * Reflections; the bare `/chat` index redirects there (`next.config.ts`).
 */
export default async function NewChatPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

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
