'use client'

import * as React from 'react'
import { useState } from 'react'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { HTTP_UNAUTHORIZED, redirectToLogin } from '@/lib/login-callback'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  buttonVariants,
  toast,
} from '@/lib/ui'
import { useReturnFocus } from '@/lib/use-return-focus'
import { cn } from '@/lib/utils'

/** The checkout route's answer to a person who has a subscription. */
const HTTP_CONFLICT = 409

// Generic on purpose: the routes' own error text never reaches the page.
const CHECKOUT_ERROR = 'Could not start checkout. Try again.'
const PORTAL_ERROR = 'Could not open billing. Try again.'

/**
 * POSTs to a Stripe redirect route and sends the browser to the returned url.
 * A 401 means signed out (the proxy's answer, #461): the person is sent to
 * sign in and comes back to this page, and nothing in that answer is read.
 * A 409 goes to `onConflict` where the caller has one.
 * Any other failure (network, non-JSON, or a response with no url) shows
 * `errorText`; it never throws, so callers need no try/finally around their
 * loading state.
 */
async function redirectFromStripe(
  request: () => Promise<Response>,
  errorText: string,
  onConflict?: () => void,
): Promise<void> {
  try {
    const res = await request()
    if (res.status === HTTP_UNAUTHORIZED) {
      redirectToLogin()
      return
    }
    if (res.status === HTTP_CONFLICT && onConflict) {
      onConflict()
      return
    }
    const data = (await res.json()) as { url?: string }
    if (data.url) {
      window.location.href = data.url
      return
    }
  } catch {
    // Reported below, the same as a response without a url.
  }
  toast.error(errorText)
}

function openBilling(): Promise<void> {
  return redirectFromStripe(() => fetch('/api/stripe/portal', { method: 'POST' }), PORTAL_ERROR)
}

interface SubscribedDialogProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onCloseAutoFocus: (event: Event) => void
}

/** Says that the person has a subscription and takes them to it in billing. */
function SubscribedDialog({
  open,
  onClose,
  onCloseAutoFocus,
}: SubscribedDialogProps): React.JSX.Element {
  const [loading, setLoading] = useState(false)

  async function handleOpenBilling(event: React.MouseEvent): Promise<void> {
    // Stays open until billing answers, instead of closing on the press.
    event.preventDefault()
    setLoading(true)
    await openBilling()
    setLoading(false)
    onClose()
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !loading && onClose()}>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>You already have a subscription</AlertDialogTitle>
          <AlertDialogDescription>You can manage it in billing.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="h-11" disabled={loading}>
            Not now
          </AlertDialogCancel>
          {/* The ordinary button look: the action's own is red, for a delete. */}
          <AlertDialogAction
            className={cn(buttonVariants(), 'h-11')}
            disabled={loading}
            onClick={handleOpenBilling}
          >
            {loading ? 'Redirecting…' : 'Open billing'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

type CheckoutPayload =
  | { type: 'subscription'; tier: 'starter' | 'growth' | 'pro' }
  | { type: 'pack'; pack: 'small' | 'medium' | 'large' }

interface CheckoutButtonProps {
  readonly payload: CheckoutPayload
  readonly label: string
}

export function CheckoutButton({ payload, label }: CheckoutButtonProps): React.JSX.Element {
  const [loading, setLoading] = useState(false)
  const [subscribed, setSubscribed] = useState(false)
  const { remember, onCloseAutoFocus } = useReturnFocus()

  async function handleClick(): Promise<void> {
    // Before the button is disabled, which takes its focus away.
    remember()
    setLoading(true)
    await redirectFromStripe(
      () =>
        fetch('/api/stripe/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      CHECKOUT_ERROR,
      () => setSubscribed(true),
    )
    setLoading(false)
  }

  return (
    <>
      {/* A 44px control that hugs its label in a phone offer row and fills the
          card from sm. */}
      <Button onClick={handleClick} disabled={loading} className="min-h-11 shrink-0 lg:w-full">
        {loading ? 'Redirecting…' : label}
      </Button>
      <SubscribedDialog
        open={subscribed}
        onClose={() => setSubscribed(false)}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  )
}

interface BillingButtonProps {
  readonly label: string
  readonly className?: string
}

/** Opens the billing portal at once. */
export function BillingButton({ label, className }: BillingButtonProps): React.JSX.Element {
  const [loading, setLoading] = useState(false)

  async function handleClick(): Promise<void> {
    setLoading(true)
    await openBilling()
    setLoading(false)
  }

  return (
    <Button
      variant="outline"
      className={cn('min-h-11', className)}
      onClick={handleClick}
      disabled={loading}
    >
      {loading ? 'Redirecting…' : label}
    </Button>
  )
}
