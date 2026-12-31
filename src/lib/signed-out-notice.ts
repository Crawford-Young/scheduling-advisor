// The one notice a signed-in page shows when a server action, or a background
// route read, finds the session ended (#485). Client only: it shows a toast, so
// the proxy must never import it (it reads `isSignedOutActionError` from the
// pure login-callback).
import { isSignedOutActionError, loginPath, redirectToLogin } from '@/lib/login-callback'
import { toast } from '@/lib/ui'

/** The chat's own words for an ended session, so the app says it one way. */
export const SIGNED_OUT_NOTICE = 'You are signed out.'
export const SIGN_IN_AGAIN_LABEL = 'Sign in again'
/** The notice's second line over an open dialog. */
export const NEW_TAB_LINE = 'It opens in a new tab, so what you typed stays here.'
/** One id, so callers failing together show one notice, not a stack. */
export const SIGNED_OUT_TOAST_ID = 'signed-out'

const OPEN_DIALOG = '[role="dialog"][data-state="open"],[role="alertdialog"][data-state="open"]'

/**
 * Whether a modal dialog is open. Radix turns presses off on the body for one; a
 * popover or the chat panel has the role but leaves the page usable, and an open
 * menu turns presses off without the role.
 */
function isModalDialogOpen(): boolean {
  return (
    document.body.style.pointerEvents === 'none' && document.querySelector(OPEN_DIALOG) !== null
  )
}

/** Leaving the page would drop what the dialog holds, so /login opens beside it. */
function openLoginInNewTab(): void {
  const { pathname, search } = window.location
  window.open(loginPath(`${pathname}${search}`), '_blank', 'noopener')
}

/** Follows dialogs opening and closing while the notice shows; one at a time, as the notice is. */
let dialogWatch: MutationObserver | null = null

function stopWatching(): void {
  dialogWatch?.disconnect()
  dialogWatch = null
}

function showNotice(overDialog: boolean): void {
  toast.error(SIGNED_OUT_NOTICE, {
    id: SIGNED_OUT_TOAST_ID,
    duration: Number.POSITIVE_INFINITY,
    // Always sent: a notice shown again under its id keeps a field it is not given.
    description: overDialog ? NEW_TAB_LINE : undefined,
    onDismiss: stopWatching,
    action: {
      label: SIGN_IN_AGAIN_LABEL,
      onClick: () => {
        stopWatching()
        if (isModalDialogOpen()) openLoginInNewTab()
        else redirectToLogin()
      },
    },
  })
  stopWatching()
  dialogWatch = new MutationObserver(() => {
    if (isModalDialogOpen() !== overDialog) showNotice(!overDialog)
  })
  // Radix writes the body's style as a modal dialog opens and as it closes.
  dialogWatch.observe(document.body, { attributes: true, attributeFilter: ['style'] })
}

/**
 * Shows the signed-out notice when `error` is a server action or a background
 * route read refused because the session has ended, and says whether it did.
 * Any other failure is left to the caller. Nothing navigates until the person
 * asks, so a draft on the page is never thrown away. While a modal dialog is open, "Sign in again" opens a new
 * tab and the notice says so; both follow the dialog, because the calendar closes
 * its form while a save runs and opens it again when the save fails.
 */
export function noticeSignedOut(error: unknown): boolean {
  if (!isSignedOutActionError(error)) return false
  showNotice(isModalDialogOpen())
  return true
}
