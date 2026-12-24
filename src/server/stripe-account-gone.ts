import 'server-only'
import type Stripe from 'stripe'
import { logger } from '@/lib/logger'
import { endSubscription, hasEnded } from '@/server/stripe-account'
import { loadStripePerson } from '@/server/stripe-person'
import { ACCOUNT_GONE, isMissingAccount, subscriptionUser } from '@/server/stripe-subscription-user'

// A plain module (never 'use server'): a Stripe event for a person whose account
// no longer exists. Their subscription ends, so nothing charges them again. A
// person is gone only when the lookup by OUR user id worked and found no row: a
// failed read throws, and a customer on no row says nothing by itself.

/** What an event is about, in Stripe's ids. A one-off purchase has no subscription. */
export interface StripeSubject {
  readonly stripeEventId: string
  readonly subscriptionId: string | null
}

/** Whether this user id has no account any more. Throws when that cannot be read. */
export async function isAccountGone(userId: string): Promise<boolean> {
  return (await loadStripePerson(userId)) === null
}

/**
 * Ends the subscription of a person who is gone, if the event has one, and logs
 * one line. Throws when it goes on, so that Stripe sends the event again.
 */
export async function endForGoneAccount(subject: StripeSubject): Promise<void> {
  const { stripeEventId, subscriptionId } = subject
  if (subscriptionId !== null) {
    const refusal = await endSubscription(subscriptionId)
    if (refusal !== null) throw refusal
  }
  logger.warn(
    { event: 'stripe_account_gone', stripeEventId, subscriptionId },
    'Stripe event for an account that no longer exists; its subscription, if any, has ended',
  )
}

/**
 * Runs `credit` for this user. One refused because the account went meanwhile
 * ends the subscription instead. Answers whether it was credited.
 */
export async function creditUnlessGone(
  userId: string,
  subject: StripeSubject,
  credit: () => Promise<void>,
): Promise<boolean> {
  try {
    await credit()
    return true
  } catch (error) {
    if (!isMissingAccount(error) || !(await isAccountGone(userId))) throw error
    await endForGoneAccount(subject)
    return false
  }
}

/** For a subscription event whose customer is on no account. */
export async function handleUnlinkedSubscription(
  subscription: Stripe.Subscription,
  stripeEventId: string,
): Promise<void> {
  if (hasEnded(subscription)) return
  const subject = { stripeEventId, subscriptionId: subscription.id }
  const user = await subscriptionUser(subscription)
  if (user === ACCOUNT_GONE) return endForGoneAccount(subject)
  if (user !== null) return
  logger.warn(
    { event: 'stripe_subscription_no_account', ...subject },
    'Stripe subscription of a customer with no account; left as it is',
  )
}
