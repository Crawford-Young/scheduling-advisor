// The one way a page reports a server action that failed for a reason the
// person can act on, so every save in the app says it alike (#49). Client
// only: it shows a toast.
//
// A tab still running an older build posts action ids the new deployment does
// not know; Next answers 409 "Server Action unavailable." and the client throws
// an error `unstable_isUnrecognizedActionError` recognises. Nothing in that tab
// can save until it is reloaded, so a retry is no help: the notice says the app
// was updated and offers a reload, and reloads only when asked, so a draft on
// the page is never thrown away.
import { unstable_isUnrecognizedActionError } from 'next/navigation'

import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import { noticeSignedOut } from '@/lib/signed-out-notice'
import { toast } from '@/lib/ui'

export const STALE_BUILD_NOTICE =
  'Cybond has been updated. Reload the page to keep going. Copy anything you typed first.'
export const RELOAD_LABEL = 'Reload'
/** One id, so every save failing in a stale tab shows one notice, not a stack. */
export const STALE_BUILD_TOAST_ID = 'stale-build'

/** Fits any action, and claims neither saved nor not saved: the answer never came. */
export const UNCONFIRMED_NOTICE =
  'Could not confirm that it went through. Check your connection, then check what was saved before you try again.'
/** One id, so several unanswered actions show one notice, not a stack. */
export const UNCONFIRMED_TOAST_ID = 'action-unconfirmed'
/** Two sentences to read, and often a reopened form to look at first. */
export const UNCONFIRMED_DURATION_MS = 15_000

/** True when `error` is an action the server no longer knows: an older build. */
export function isStaleBuildError(error: unknown): boolean {
  return error instanceof Error && unstable_isUnrecognizedActionError(error)
}

/**
 * Shows the updated notice when `error` comes from an older build, and says
 * whether it did. Any other failure is left to the caller.
 */
export function noticeStaleBuild(error: unknown): boolean {
  if (!isStaleBuildError(error)) return false
  toast.error(STALE_BUILD_NOTICE, {
    id: STALE_BUILD_TOAST_ID,
    duration: Number.POSITIVE_INFINITY,
    action: { label: RELOAD_LABEL, onClick: () => window.location.reload() },
  })
  return true
}

/**
 * Shows the notice for a failure the person can act on (an ended session or an
 * older build) and says whether it did. A caller showing its own failure
 * message calls this first and returns when it is true, so the person sees the
 * one notice that tells them what to do instead of a "Try again" that cannot
 * work.
 */
export function noticeActionError(error: unknown): boolean {
  return noticeSignedOut(error) || noticeStaleBuild(error)
}

/**
 * A `.catch` handler for a call that settles its failure as a value: it shows
 * the notice when there is one, then settles as `value` either way.
 */
export function noticeThen<T>(value: T): (error: unknown) => T {
  return (error) => {
    noticeActionError(error)
    return value
  }
}

/** What a `noticeElse` handler settles as when the notice showed. */
export const NOTICED: unique symbol = Symbol('action-error-notice')

/**
 * A `.catch` handler for a call whose failure leads to a message of its own: it
 * settles as `NOTICED` when the notice showed, so the caller returns without a
 * second message, and as `value` for any other failure.
 */
export function noticeElse<T>(value: T): (error: unknown) => T | typeof NOTICED {
  return (error) => (noticeActionError(error) ? NOTICED : value)
}

/**
 * A `.catch` handler for a save with no failure path of its own: it settles as
 * `NOTICED` when the notice showed, so the caller returns with the page (and any
 * draft on it) left as it was, and rethrows any other failure unchanged.
 */
export function noticeOrThrow(error: unknown): typeof NOTICED {
  if (noticeActionError(error)) return NOTICED
  throw error
}

/** What `noticeUnconfirmed` settles as when nobody knows whether the action went through. */
export const UNCONFIRMED: unique symbol = Symbol('action-unconfirmed')

/**
 * A `.catch` handler that keeps the page when an action's request failed (no
 * connection, a dropped answer, a server error). An ended session or an older
 * build shows its own notice and settles as `NOTICED`. Any other failure shows
 * `UNCONFIRMED_NOTICE`, is still reported, and settles as `UNCONFIRMED`: the
 * action may or may not have been stored, so the caller keeps what was typed and
 * reads the page's data again through `useRefreshWhenReachable`, never with a
 * bare `router.refresh()`, which leaves the page when there is no connection.
 */
export function noticeUnconfirmed(error: unknown): typeof NOTICED | typeof UNCONFIRMED {
  if (noticeActionError(error)) return NOTICED
  toast.error(UNCONFIRMED_NOTICE, { id: UNCONFIRMED_TOAST_ID, duration: UNCONFIRMED_DURATION_MS })
  reportBoundaryError(error, window.location.pathname, sendClientError)
  return UNCONFIRMED
}

/** For a window `error` or `unhandledrejection` listener: an action failure no caller caught. */
export function noticeActionErrorEvent(event: ErrorEvent | PromiseRejectionEvent): void {
  noticeActionError('reason' in event ? event.reason : event.error)
}
