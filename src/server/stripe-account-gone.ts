import 'server-only'
import { logger } from '@/lib/logger'
import { stripe } from '@/lib/stripe'
import { endSubscription } from '@/server/stripe-account'
import { loadStripePerson } from '@/server/stripe-person'
import { isThisSite } from '@/server/stripe-site'
import { isMissingAccount } from '@/server/stripe-subscription-user'

// A plain module (never 'use server'): a Stripe event for a person whose account
// no longer exists. Their subscription ends, so nothing charges them again.

/** What an event is about, in Stripe's ids. A one-off purchase has no subscription. */
export interface StripeSubject {
  readonly stripeEventId: string
  readonly subscriptionId: string | null
}

type KeptReason = 'no_user_id' | 'other_site' | 'account_exists'

/** Whether this user id has no account any more. Throws when that cannot be read. */
export async function isAccountGone(userId: string): Promise<boolean> {
  return (await loadStripePerson(userId)) === null
}

/**
 * Why this subscription must go on, null when it may end: as Stripe has it now,
 * it was sold by this deployment to a user id that has no account. A customer on
 * no row, or a user id from anywhere else, is not enough. Throws when Stripe or
 * the database cannot be read.
 */
async function reasonToKeep(subscriptionId: string): Promise<KeptReason | null> {
  const { metadata } = await stripe.subscriptions.retrieve(subscriptionId)
  if (!metadata.userId) return 'no_user_id'
  if (!isThisSite(metadata.site)) return 'other_site'
  return (await isAccountGone(metadata.userId)) ? null : 'account_exists'
}

/**
 * For an event whose person is, or may be, gone: ends its subscription if
 * nothing speaks for keeping it, and logs one line either way. Throws when that
 * cannot be told or Stripe refused, so that Stripe sends the event again.
 */
export async function endIfAccountGone(subject: StripeSubject): Promise<void> {
  const { stripeEventId, subscriptionId } = subject
  if (subscriptionId !== null) {
    const reason = await reasonToKeep(subscriptionId)
    if (reason !== null) {
      const fields = { event: 'stripe_subscription_kept', reason, stripeEventId, subscriptionId }
      const message = 'Stripe subscription on no account here; left as it is'
      // A checkout of a live person can still be on its way.
      if (reason === 'account_exists') logger.info(fields, message)
      else logger.warn(fields, message)
      return
    }
    const refusal = await endSubscription(subscriptionId)
    if (refusal !== null) throw refusal
  }
  logger.warn(
    { event: 'stripe_account_gone', stripeEventId, subscriptionId },
    'Stripe event for an account that no longer exists; its subscription, if any, has ended',
  )
}

/**
 * Runs `credit` for this user. One refused because the account went meanwhile is
 * handled as an event of a person who is gone. Answers whether it was credited.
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
    await endIfAccountGone(subject)
    return false
  }
}
