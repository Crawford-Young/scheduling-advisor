import * as React from 'react'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { getFriends, getIncomingRequests, getOutgoingRequests } from '@/server/queries/friends'
import { FriendsTabs } from '@/components/friends/friends-tabs'

export default async function FriendsPage(): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/friends')

  const [friends, incoming, outgoing] = await Promise.all([
    getFriends(session.user.id),
    getIncomingRequests(session.user.id),
    getOutgoingRequests(session.user.id),
  ])

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-5xl">
        <h1 className="sr-only">Friends</h1>
        <FriendsTabs friends={friends} incoming={incoming} outgoing={outgoing} />
      </div>
    </ViewTransition>
  )
}
