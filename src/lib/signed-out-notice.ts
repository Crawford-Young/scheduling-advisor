// The one notice a signed-in page shows when a server action, or a background
// route read, finds the session ended (#485). Client only: it shows a toast, so
// the proxy must never import it (it reads `isSignedOutActionError` from the
// pure login-callback).
import { isSignedOutActionError, redirectToLogin } from '@/lib/login-callback'
import { toast } from '@/lib/ui'

/** The chat's own words for an ended session, so the app says it one way. */
export const SIGNED_OUT_NOTICE = 'You are signed out.'
export const SIGN_IN_AGAIN_LABEL = 'Sign in again'
/** One id, so callers failing together show one notice, not a stack. */
export const SIGNED_OUT_TOAST_ID = 'signed-out'

/**
 * Shows the signed-out notice when `error` is a server action or a background
 * route read refused because the session has ended, and says whether it did. Any other failure is left to
 * the caller. Nothing navigates until the person asks, so a draft on the page
 * is never thrown away.
 */
export function noticeSignedOut(error: unknown): boolean {
  if (!isSignedOutActionError(error)) return false
  toast.error(SIGNED_OUT_NOTICE, {
    id: SIGNED_OUT_TOAST_ID,
    duration: Number.POSITIVE_INFINITY,
    action: { label: SIGN_IN_AGAIN_LABEL, onClick: () => redirectToLogin() },
  })
  return true
}
