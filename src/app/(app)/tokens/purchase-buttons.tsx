'use client'

import * as React from 'react'
import { useState } from 'react'
import { HTTP_UNAUTHORIZED, redirectToLogin } from '@/lib/login-callback'
import { Button, toast } from '@/lib/ui'

// Generic on purpose: the routes' own error text never reaches the page.
const CHECKOUT_ERROR = 'Could not start checkout. Try again.'
const PORTAL_ERROR = 'Could not open billing. Try again.'

/**
 * POSTs to a Stripe redirect route and sends the browser to the returned url.
 * A 401 means signed out (the proxy's answer, #461): the person is sent to
 * sign in and comes back to this page, and nothing in that answer is read.
 * Any other failure (network, non-JSON, or a response with no url) shows
 * `errorText`; it never throws, so callers need no try/finally around their
 * loading state.
 */
async function redirectFromStripe(
  request: () => Promise<Response>,
  errorText: string,
): Promise<void> {
  try {
    const res = await request()
    if (res.status === HTTP_UNAUTHORIZED) {
      redirectToLogin()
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

type CheckoutPayload =
  | { type: 'subscription'; tier: 'starter' | 'growth' | 'pro' }
  | { type: 'pack'; pack: 'small' | 'medium' | 'large' }

interface CheckoutButtonProps {
  readonly payload: CheckoutPayload
  readonly label: string
  readonly variant?: 'default' | 'outline'
}

export function CheckoutButton({
  payload,
  label,
  variant = 'default',
}: CheckoutButtonProps): React.JSX.Element {
  const [loading, setLoading] = useState(false)

  async function handleClick(): Promise<void> {
    setLoading(true)
    await redirectFromStripe(
      () =>
        fetch('/api/stripe/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      CHECKOUT_ERROR,
    )
    setLoading(false)
  }

  return (
    // A 44px control that hugs its label in a phone offer row and fills the
    // card from sm.
    <Button
      variant={variant}
      onClick={handleClick}
      disabled={loading}
      className="min-h-11 shrink-0 sm:w-full"
    >
      {loading ? 'Redirecting…' : label}
    </Button>
  )
}

export function ManageSubscriptionButton(): React.JSX.Element {
  const [loading, setLoading] = useState(false)

  async function handleManage(): Promise<void> {
    setLoading(true)
    await redirectFromStripe(() => fetch('/api/stripe/portal', { method: 'POST' }), PORTAL_ERROR)
    setLoading(false)
  }

  return (
    <Button variant="outline" className="min-h-11" onClick={handleManage} disabled={loading}>
      {loading ? 'Redirecting…' : 'Manage subscription'}
    </Button>
  )
}
