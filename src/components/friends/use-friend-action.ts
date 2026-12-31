'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { isOutOfDateRefusal } from '@/lib/friendship-refusals'

interface FriendActionOk {
  readonly data: unknown
}

interface FriendActionFailure {
  readonly error: unknown
}

export type FriendActionResult = FriendActionOk | FriendActionFailure

export const FRIEND_ACTION_ERROR_MESSAGE = 'Something went wrong. Try again.'
/** The friendship changed since the page loaded: the refresh shows it as it is now. */
export const FRIEND_ACTION_OUT_OF_DATE_MESSAGE = 'This changed since the page loaded.'
// The row's action slot never shrinks, so the line is capped to wrap: uncapped
// it squeezes the name column away on a narrow phone.
export const FRIEND_ACTION_ERROR_CLASS = 'text-destructive-text max-w-28 text-right text-sm'

/** Each runs before the route refreshes, which may take the pressed control away. */
interface Answered {
  readonly onDone: () => void
  /** The friendship had already changed: nothing was done. */
  readonly onOutOfDate: () => void
  /** No answer came: it may have been done. Runs before the page catches up. */
  readonly onUnconfirmed?: () => void
}

interface FriendRequestAction {
  readonly isPending: boolean
  /** The inline line to show, or null. */
  readonly error: string | null
  readonly run: (action: () => Promise<FriendActionResult>, answered?: Answered) => void
}

/**
 * Runs a friend action inside a transition, refreshing the route on success
 * (wrapped in a nested `startTransition` so `router.refresh()` survives the
 * view transition abort trap) and surfacing an inline error on failure. A
 * refusal because the friendship has changed since refreshes too: pressing the
 * same button again could never work. A tab on an older build shows the shared
 * update notice instead, and a request that got no answer the shared
 * unconfirmed one.
 * The single home for this sequence — FriendButton, both /friends lists, and
 * the add-friend dialog all consume it.
 */
export function useFriendRequestAction(): FriendRequestAction {
  const router = useRouter()
  const [isPending, startTransition] = React.useTransition()
  const [error, setError] = React.useState<string | null>(null)
  const catchUp = useRefreshWhenReachable(() => React.startTransition(() => router.refresh()))

  function run(action: () => Promise<FriendActionResult>, answered?: Answered): void {
    setError(null)
    startTransition(async () => {
      const result = await action().catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        answered?.onUnconfirmed?.()
        catchUp()
        return
      }
      if ('error' in result) {
        const isOutOfDate = isOutOfDateRefusal(result.error)
        setError(isOutOfDate ? FRIEND_ACTION_OUT_OF_DATE_MESSAGE : FRIEND_ACTION_ERROR_MESSAGE)
        if (!isOutOfDate) return
        answered?.onOutOfDate()
      } else {
        answered?.onDone()
      }
      React.startTransition(() => router.refresh())
    })
  }

  return { isPending, error, run }
}
