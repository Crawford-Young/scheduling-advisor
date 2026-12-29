'use client'

import * as React from 'react'
import { signOut } from 'next-auth/react'
import {
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
  Label,
} from '@/lib/ui'
import { dropDeviceSubscription } from '@/hooks/use-push-subscription'
import {
  CONFIRMATION_MAX_LENGTH,
  confirmationWord,
  isDeletionConfirmed,
} from '@/lib/account-delete-confirmation'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { cn } from '@/lib/utils'
import { deleteMyAccount } from '@/server/actions/account'

const DELETED_PATH = '/login?account=deleted'
/** The longest the way out waits for the browser: the account is gone either way. */
const LEAVE_TIMEOUT_MS = 3000

const NOT_DELETED = 'Your account could not be deleted. It is still here. Try again.'
const LOST_ANSWER =
  'We lost the connection and cannot tell if your account was deleted. Reload the page to check.'

/**
 * `active` is a paid plan of their own; a plan given to them is not one.
 * `possible` is a Stripe customer without a paid plan (a payment that failed, a
 * plan that ended): what is left there is ended too, so the dialog says so.
 */
export type HeldSubscription = 'active' | 'possible' | 'none'

export interface DeleteAccountPerson {
  readonly username: string | null
  readonly subscription: HeldSubscription
  readonly credits: number
  readonly googleCalendarLinked: boolean
}

type Answer = Awaited<ReturnType<typeof deleteMyAccount>>
type Failure = Exclude<Answer, { readonly status: 'deleted' }>

/** What to tell the person. Each line must be true of the account as it is now. */
function failureText(failure: Failure): string {
  if ('error' in failure) {
    if (failure.error === 'Too many requests')
      return 'Too many tries. Wait a minute, then try again.'
    if (failure.error === 'Unauthorized') return 'You are signed out. Sign in and try again.'
    return NOT_DELETED
  }
  if (failure.status === 'mismatch') {
    return 'That is not your current username. Reload the page and try again.'
  }
  if (failure.status === 'not_deleted') {
    return failure.subscriptionEnded
      ? 'Your subscription has ended, but your account could not be deleted. It is still here. Try again.'
      : NOT_DELETED
  }
  return {
    none: 'We could not check your billing, so nothing was deleted. Try again.',
    some: 'Your account is still here. A subscription has ended, but we could not check the rest of your billing. Try again.',
    unsure:
      'Your account is still here. Your subscription may have ended, but we could not check. Try again.',
  }[failure.ended]
}

/** Whether a failed try may already have ended the subscription. */
function endedSubscription(failure: Failure): boolean {
  if ('error' in failure || failure.status === 'mismatch') return false
  return failure.status === 'not_deleted' ? failure.subscriptionEnded : failure.ended !== 'none'
}

/**
 * Leaves for the public confirmation. This browser's push subscription and
 * session cookie go first, though neither works any more without the account,
 * so a failure or a browser that never answers does not hold the person here.
 */
async function leave(): Promise<void> {
  await Promise.race([
    Promise.allSettled([dropDeviceSubscription(), signOut({ redirect: false })]),
    new Promise((resolve) => setTimeout(resolve, LEAVE_TIMEOUT_MS)),
  ])
  // A full load: the router still holds pages of the account.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- see above
  window.location.assign(DELETED_PATH)
}

const SUBSCRIPTION_TEXT: Readonly<Record<HeldSubscription, string>> = {
  active: 'Your subscription ends now. ',
  possible: 'Any subscription you still have ends now. ',
  none: '',
}

interface MoneyLineProps {
  readonly subscription: HeldSubscription
  readonly credits: number
}

/** Shown only to someone who has, or may have, a subscription or credits ("tokens" to people). */
function MoneyLine({ subscription, credits }: MoneyLineProps): React.JSX.Element {
  const count = credits.toLocaleString('en-US')
  const lost =
    credits === 1 ? 'Your 1 unused token is lost. ' : `Your ${count} unused tokens are lost. `
  return (
    <p className="text-foreground">
      {SUBSCRIPTION_TEXT[subscription]}
      {credits > 0 && lost}
      {"There's no automatic refund."}
    </p>
  )
}

// Short screens and 200% zoom: the dialog scrolls inside itself, never off the screen.
const CONTENT_CLASS = cn(DIALOG_GUTTER_CLASS, 'max-h-[calc(100dvh-2rem)] overflow-y-auto')

interface DeleteAccountDialogProps extends DeleteAccountPerson {
  readonly onClose: () => void
}

/** The open dialog: what goes, the username to type, and how it went. */
export function DeleteAccountDialog({
  username,
  subscription,
  credits,
  googleCalendarLinked,
  onClose,
}: DeleteAccountDialogProps): React.JSX.Element {
  const inputId = React.useId()
  const errorId = React.useId()
  const [typed, setTyped] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [subscriptionEnded, setSubscriptionEnded] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  // The state is a render behind: a second press in the same moment reads this.
  const running = React.useRef(false)

  async function run(): Promise<void> {
    const answer = await deleteMyAccount(typed).catch(noticeElse(null))
    if (
      answer !== null &&
      answer !== NOTICED &&
      'status' in answer &&
      answer.status === 'deleted'
    ) {
      if (answer.notice === undefined) await leave()
      else setNotice(answer.notice)
      return
    }
    running.current = false
    setBusy(false)
    if (answer === NOTICED) {
      // The notice has the button to press, and an open dialog holds it out of reach.
      onClose()
      return
    }
    setError(answer === null ? LOST_ANSWER : failureText(answer))
    if (answer !== null && endedSubscription(answer)) setSubscriptionEnded(true)
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (running.current || !isDeletionConfirmed(username, typed)) return
    running.current = true
    setBusy(true)
    setError(null)
    void run()
  }

  if (notice !== null) {
    return (
      <AlertDialogContent
        className={CONTENT_CLASS}
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          void leave()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Your account is deleted</AlertDialogTitle>
          <AlertDialogDescription>{notice}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button type="button" className="min-h-11" autoFocus onClick={() => void leave()}>
            OK
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    )
  }

  const hasMoney = subscription !== 'none' || credits > 0
  return (
    <AlertDialogContent
      className={CONTENT_CLASS}
      onEscapeKeyDown={(event) => {
        if (busy) event.preventDefault()
      }}
    >
      <AlertDialogHeader>
        <AlertDialogTitle>Delete your account?</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="space-y-2">
            <p>
              This deletes your profile, calendar, check-ins, goals, friends, chats with Cy and
              connected apps. You will be signed out on every device. You cannot undo this.
            </p>
            <p>
              If you got free tokens from a deal, we keep a code made from your email, to stop the
              same email from getting that deal or a second sign-up deal. We delete it after 12
              months, or when the deal ends if that is later. It does not contain your email.
            </p>
            {googleCalendarLinked && <p>Events in your Google Calendar stay there.</p>}
            {hasMoney && (
              <MoneyLine
                subscription={subscriptionEnded ? 'none' : subscription}
                credits={credits}
              />
            )}
          </div>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <form onSubmit={handleSubmit} className="grid gap-4">
        <div className="space-y-2">
          <Label htmlFor={inputId} className="wrap-anywhere">
            {`Type ${confirmationWord(username)} to confirm`}
          </Label>
          <Input
            id={inputId}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            readOnly={busy}
            maxLength={CONFIRMATION_MAX_LENGTH}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby={error === null ? undefined : errorId}
          />
        </div>
        {error !== null && (
          <p id={errorId} role="alert" className="text-destructive-text text-sm">
            {error}
          </p>
        )}
        <p role="status" className="text-muted-foreground text-sm empty:hidden">
          {busy ? 'Deleting your account. This can take a minute.' : null}
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel
            className="min-h-11 aria-disabled:opacity-50"
            aria-disabled={busy || undefined}
            onClick={(event) => {
              if (busy) event.preventDefault()
            }}
          >
            Cancel
          </AlertDialogCancel>
          {/* aria-disabled while busy, not disabled: a disabled button drops its focus. */}
          <Button
            type="submit"
            variant="destructive"
            className="min-h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            disabled={!isDeletionConfirmed(username, typed)}
            aria-disabled={busy || undefined}
          >
            {busy ? 'Deleting…' : 'Delete account'}
          </Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  )
}
