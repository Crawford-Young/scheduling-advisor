'use client'

import * as React from 'react'
import { signOut } from 'next-auth/react'
import { unstable_rethrow } from 'next/navigation'
import { usePushSubscription } from '@/hooks/use-push-subscription'
import { noticeActionError } from '@/lib/action-error-notice'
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
  /** The button's content. */
  readonly children: React.ReactNode
}

/** `work`'s answer, or false once `ms` runs out; `work` itself runs on. */
async function inTime(work: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Removes this device's subscription through `unsubscribe`, only when there is
 * one: `getRegistration` answers at once, where the hook's wait on `ready` can
 * take seconds. True once settled, failed or not: a failure never stops the
 * sign-out. A server row left behind is pruned at the push service's 410 only if
 * the browser's half worked; with both refused, this device can still be reminded.
 */
async function removalSettled(unsubscribe: () => Promise<void>): Promise<boolean> {
  try {
    const registration = await navigator.serviceWorker.getRegistration()
    if (await registration?.pushManager.getSubscription()) await unsubscribe()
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
 * actions. next-auth/react also settles, and would go to /login, when the
 * endpoint refused, so the page moves only on an answer that says signed out.
 */
async function signedOutDirectly(): Promise<boolean> {
  try {
    if (!isSignedOut(await signOut({ redirect: false, redirectTo: LOGIN_PATH }))) return false
  } catch {
    return false
  }
  // A full load: the router still holds pages of the session that just ended.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- see above
  window.location.assign(LOGIN_PATH)
  return true
}

/**
 * The one sign-out form (sidebar and /me). It takes this device off push first,
 * while the session can still delete the row, so a signed-out device gets no
 * reminders; the account's reminders switch is not touched. A failed removal
 * never stops the sign-out, and a failed sign-out stays on the page and says so.
 * `action` stays on the form, so a press before hydration, or without
 * JavaScript, posts it and signs out with no removal.
 */
export function SignOutForm({
  action,
  label,
  className,
  children,
}: SignOutFormProps): React.JSX.Element {
  const { isSupported, unsubscribe } = usePushSubscription()
  const [signingOut, setSigningOut] = React.useState(false)
  // The state is a render behind: a second press in the same moment reads this.
  const busy = React.useRef(false)
  const signedOut = React.useRef(false)
  // The failure notice's own id, new each time: Sonner loses a toast shown again
  // under an id that is still fading out, as after a retry that fails at once.
  const failureNotice = React.useRef<string | number | null>(null)

  function dismissFailure(): void {
    if (failureNotice.current !== null) toast.dismiss(failureNotice.current)
  }

  /** `route`'s answer; a sign-out, even one landing after its cap, takes the failure notice away. */
  async function landed(route: () => Promise<boolean>): Promise<boolean> {
    if (!(await route())) return false
    signedOut.current = true
    dismissFailure()
    return true
  }

  async function removeThenSignOut(): Promise<void> {
    dismissFailure()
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

    const removed =
      !isSupported || (await inTime(removalSettled(unsubscribe), PUSH_REMOVAL_TIMEOUT_MS))
    // Next runs server actions one at a time: past the cap, `action` would wait on
    // the removal still in flight, so it goes last.
    const routes = removed
      ? [signedOutByAction, signedOutDirectly]
      : [signedOutDirectly, signedOutByAction]
    for (const route of routes) {
      // Held until the page goes away.
      if (await inTime(landed(route), SIGN_OUT_TIMEOUT_MS)) return
    }
    busy.current = false
    setSigningOut(false)
    if (noticed || signedOut.current) return
    failureNotice.current = toast.error(
      'Could not sign you out. Check your connection and try again.',
    )
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (busy.current) return
    busy.current = true
    setSigningOut(true)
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
