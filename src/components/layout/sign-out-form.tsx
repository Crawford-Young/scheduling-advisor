'use client'

import * as React from 'react'
import { signOut } from 'next-auth/react'
import { unstable_rethrow } from 'next/navigation'
import { usePushSubscription } from '@/hooks/use-push-subscription'
import { noticeActionError } from '@/lib/action-error-notice'
import { clearKeptChat } from '@/lib/chat/kept-chat'
import { inTime } from '@/lib/in-time'
import { toast } from '@/lib/ui'
import { cn } from '@/lib/utils'

/** The longest a sign-out waits for this device's push subscription to be removed. */
export const PUSH_REMOVAL_TIMEOUT_MS = 2_000
/** The longest one way of signing out is waited on before the next is tried. */
export const SIGN_OUT_TIMEOUT_MS = 5_000

const LOGIN_PATH = '/login'

interface SignOutFormProps {
  /** The server action that ends the session and redirects to /login. */
  readonly action: () => Promise<void>
  /** The button's accessible name, when its content is an icon alone. */
  readonly label?: string
  /** The button's classes. */
  readonly className?: string
  /** Where a sign-out ends when `action` did not carry it there: the same address `action` goes to. */
  readonly signInPath?: string
  /** Told true when a sign-out starts, and false when it failed and the page stays. */
  readonly onSigningOut?: (signingOut: boolean) => void
  /** The button's content. */
  readonly children: React.ReactNode
}

/**
 * The failure notice on screen, whichever form showed it: /me has two at desktop
 * width. Its id is new each time: Sonner loses a toast shown again under an id
 * that is still fading out, as after a retry that fails at once.
 */
let failureNotice: string | number | null = null
/** Whether a form's sign-out landed since the last attempt began. */
let signedOut = false

function dismissFailure(): void {
  if (failureNotice !== null) toast.dismiss(failureNotice)
  failureNotice = null
}

/**
 * `route`'s answer. A sign-out, even one landing after its cap, takes the failure
 * notice away, and what the chat kept since the press: Cy can answer until then.
 */
async function landed(route: () => Promise<boolean>): Promise<boolean> {
  if (!(await route())) return false
  signedOut = true
  clearKeptChat()
  dismissFailure()
  return true
}

/**
 * Takes this device off push through `unsubscribe`. True once settled, failed or
 * not: a failure never stops the sign-out. A server row left behind is pruned at
 * the push service's 410 only if the browser's half worked; with both refused,
 * this device can still be reminded until the app is next opened signed in here.
 */
async function removalSettled(unsubscribe: () => Promise<void>): Promise<boolean> {
  try {
    await unsubscribe()
  } catch (error) {
    noticeActionError(error)
  }
  return true
}

/** Next's client rejects an action that redirected, as a finished sign-out does. */
function isRedirect(error: unknown): boolean {
  try {
    unstable_rethrow(error)
    return false
  } catch {
    return true
  }
}

/** Whether Auth.js's answer is a sign-out: a refused one has no URL, or one with an `error`; throws on a malformed one. */
function isSignedOut(answer: { readonly url?: string } | null): boolean {
  if (!answer?.url) return false
  return !new URL(answer.url, window.location.href).searchParams.has('error')
}

/**
 * Signs out through Auth.js's own endpoint, outside Next's queue of server
 * actions, then loads `signInPath`. next-auth/react also settles when the
 * endpoint refused, so the page moves only on an answer that says signed out.
 */
async function signedOutDirectly(signInPath: string): Promise<boolean> {
  try {
    if (!isSignedOut(await signOut({ redirect: false, redirectTo: LOGIN_PATH }))) return false
  } catch {
    return false
  }
  // A full load: the router still holds pages of the session that just ended.
  window.location.assign(signInPath)
  return true
}

/**
 * The sign-out form of the sidebar, /me and the consent page's "Not you?" (/login
 * has a plain one of its own).
 * A press clears this tab's kept chat data, so the next person here does not find
 * it. The form then takes this device off push first, while the session can still
 * delete the row, so a signed-out device gets no reminders; the account's
 * reminders switch is not touched. A failed removal never stops the sign-out, and
 * a failed sign-out stays on the page and says so.
 * `action` stays on the form, so a press before hydration, or without
 * JavaScript, posts it and signs out with no removal.
 */
export function SignOutForm({
  action,
  label,
  className,
  signInPath = LOGIN_PATH,
  onSigningOut,
  children,
}: SignOutFormProps): React.JSX.Element {
  const { isSupported, unsubscribe } = usePushSubscription()
  const [signingOut, setSigningOut] = React.useState(false)
  // The state is a render behind: a second press in the same moment reads this.
  const busy = React.useRef(false)

  function markSigningOut(on: boolean): void {
    busy.current = on
    setSigningOut(on)
    onSigningOut?.(on)
  }

  async function removeThenSignOut(): Promise<void> {
    dismissFailure()
    signedOut = false
    let noticed = false
    async function signedOutByAction(): Promise<boolean> {
      try {
        await action()
        return true
      } catch (error) {
        if (isRedirect(error)) return true
        noticed = noticeActionError(error)
        return false
      }
    }

    const direct = (): Promise<boolean> => signedOutDirectly(signInPath)
    const removed =
      !isSupported || (await inTime(removalSettled(unsubscribe), PUSH_REMOVAL_TIMEOUT_MS))
    // Next runs server actions one at a time: past the cap, `action` would wait on
    // the removal still in flight, so it goes last.
    const routes = removed ? [signedOutByAction, direct] : [direct, signedOutByAction]
    for (const route of routes) {
      // Held until the page goes away.
      if (await inTime(landed(route), SIGN_OUT_TIMEOUT_MS)) return
    }
    markSigningOut(false)
    if (noticed || signedOut) return
    failureNotice = toast.error('Could not sign you out. Check your connection and try again.')
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (busy.current) return
    markSigningOut(true)
    clearKeptChat()
    void removeThenSignOut()
  }

  return (
    <form action={action} onSubmit={handleSubmit}>
      {/* aria-disabled, not disabled: a natively disabled button drops its focus. */}
      <button
        type="submit"
        aria-label={label}
        aria-disabled={signingOut || undefined}
        className={cn(className, 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50')}
      >
        {children}
      </button>
    </form>
  )
}
