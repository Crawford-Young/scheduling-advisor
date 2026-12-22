'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { NOTICED, noticeOrThrow } from '@/lib/action-error-notice'

interface FriendActionOk {
  readonly data: unknown
}

interface FriendActionFailure {
  readonly error: unknown
}

export type FriendActionResult = FriendActionOk | FriendActionFailure

export const FRIEND_ACTION_ERROR_MESSAGE = 'Something went wrong. Try again.'

interface FriendRequestAction {
  readonly isPending: boolean
  readonly hasError: boolean
  readonly run: (action: () => Promise<FriendActionResult>) => void
}

/**
 * Runs a friend action inside a transition, refreshing the route on success
 * (wrapped in a nested `startTransition` so `router.refresh()` survives the
 * `experimental.viewTransition` abort trap) and surfacing an inline error on
 * failure. A tab on an older build shows the shared update notice instead.
 * The single home for this sequence — FriendButton, both /friends lists, and
 * the add-friend dialog all consume it.
 */
export function useFriendRequestAction(): FriendRequestAction {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  const [hasError, setHasError] = React.useState(false)

  function run(action: () => Promise<FriendActionResult>): void {
    setHasError(false)
    startTransition(async () => {
      const result = await action().catch(noticeOrThrow)
      if (result === NOTICED) return
      if ('error' in result) {
        setHasError(true)
        return
      }
      React.startTransition(() => router.refresh())
    })
  }

  return { isPending, hasError, run }
}
