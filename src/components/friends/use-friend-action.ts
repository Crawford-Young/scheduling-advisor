'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'

interface FriendActionOk {
  readonly data: unknown
}

interface FriendActionFailure {
  readonly error: unknown
}

export type FriendActionResult = FriendActionOk | FriendActionFailure

export const FRIEND_ACTION_ERROR_MESSAGE = 'Something went wrong. Try again.'
// The row's action slot never shrinks, so the line is capped to wrap: uncapped
// it squeezes the name column away on a narrow phone.
export const FRIEND_ACTION_ERROR_CLASS = 'text-destructive-text max-w-28 text-right text-sm'

interface FriendRequestAction {
  readonly isPending: boolean
  readonly hasError: boolean
  /** `onDone` runs only after a success, before the route refreshes. */
  readonly run: (action: () => Promise<FriendActionResult>, onDone?: () => void) => void
}

/**
 * Runs a friend action inside a transition, refreshing the route on success
 * (wrapped in a nested `startTransition` so `router.refresh()` survives the
 * view transition abort trap) and surfacing an inline error on
 * failure. A tab on an older build shows the shared update notice instead, and a
 * request that got no answer the shared unconfirmed one.
 * The single home for this sequence — FriendButton, both /friends lists, and
 * the add-friend dialog all consume it.
 */
export function useFriendRequestAction(): FriendRequestAction {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  const [hasError, setHasError] = React.useState(false)
  const catchUp = useRefreshWhenReachable(() => React.startTransition(() => router.refresh()))

  function run(action: () => Promise<FriendActionResult>, onDone?: () => void): void {
    setHasError(false)
    startTransition(async () => {
      const result = await action().catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        catchUp()
        return
      }
      if ('error' in result) {
        setHasError(true)
        return
      }
      onDone?.()
      React.startTransition(() => router.refresh())
    })
  }

  return { isPending, hasError, run }
}
