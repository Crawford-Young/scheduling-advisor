import 'server-only'
import Stripe from 'stripe'
import { stripe } from '@/lib/stripe'

// A plain module (never 'use server'): what one person has at Stripe, and how one
// checkout page or subscription is ended for certain. A list is complete or the
// call throws, so a caller never decides on part of one; every page is read by
// iterating (the SDK's autoPagingToArray stops at its limit without saying so).

/** One person, loaded by the caller from the signed-in user's own row. */
export interface StripePerson {
  readonly id: string
  readonly email: string
  readonly stripeCustomerId: string | null
}

const PAGE_SIZE = 100

/** The subscription statuses that can never charge again. */
const ENDED_STATUSES: readonly string[] = [
  'canceled',
  'incomplete_expired',
] satisfies Stripe.Subscription.Status[]

const LIVE_OBJECT_WITH_TEST_KEY = /similar object exists in live mode/i

/**
 * Whether Stripe answered that the object asked for does not exist. Not so for
 * a live object asked for with a test key: that one exists and may charge.
 */
export function isMissingAtStripe(error: unknown): error is Stripe.errors.StripeError {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError &&
    error.code === 'resource_missing' &&
    !LIVE_OBJECT_WITH_TEST_KEY.test(error.message)
  )
}

/** The id of a Stripe reference, which is an id or the expanded object. */
export function stripeIdOf(reference: string | { readonly id: string }): string {
  return typeof reference === 'string' ? reference : reference.id
}

/** Whether this subscription can never charge again. */
export function hasEnded({ status }: Pick<Stripe.Subscription, 'status'>): boolean {
  return ENDED_STATUSES.includes(status)
}

/**
 * This person's open checkout sessions, of every mode. Stripe has no filter on
 * `client_reference_id`, so it is matched here over all open sessions.
 */
export async function openCheckoutSessions(
  person: StripePerson,
): Promise<Stripe.Checkout.Session[]> {
  const mine: Stripe.Checkout.Session[] = []
  for await (const session of stripe.checkout.sessions.list({ status: 'open', limit: PAGE_SIZE })) {
    if (session.client_reference_id === person.id) mine.push(session)
  }
  return mine
}

/**
 * Every Stripe customer known to be this person's, the row's first: the row
 * holds one, and a checkout that named none made its own. The email only
 * narrows the list; the person's id on the session decides.
 */
export async function stripeCustomerIds(person: StripePerson): Promise<string[]> {
  const ids = new Set<string>()
  if (person.stripeCustomerId !== null) ids.add(person.stripeCustomerId)
  const completed = stripe.checkout.sessions.list({
    status: 'complete',
    customer_details: { email: person.email },
    limit: PAGE_SIZE,
  })
  for await (const { client_reference_id: owner, customer } of completed) {
    if (owner !== person.id || customer === null) continue
    ids.add(stripeIdOf(customer))
  }
  return [...ids]
}

/** Every subscription of these customers that has not ended, so could still charge. */
export async function chargeableSubscriptions(
  customerIds: readonly string[],
): Promise<Stripe.Subscription[]> {
  const found: Stripe.Subscription[] = []
  for (const customer of new Set(customerIds)) {
    try {
      const all = stripe.subscriptions.list({ customer, status: 'all', limit: PAGE_SIZE })
      for await (const subscription of all) {
        if (!hasEnded(subscription)) found.push(subscription)
      }
    } catch (error) {
      // Deleting a customer cancels its subscriptions, so one that is gone has
      // nothing left. `param` tells it from a page cursor that went missing.
      if (isMissingAtStripe(error) && error.param === 'customer') continue
      throw error
    }
  }
  return found
}

/**
 * Closes one checkout page. Answers the customer of one that was paid before it
 * could be closed, null when there is none. Throws when it may still be open, or
 * when it sold a subscription that cannot be found from here.
 */
export async function closeCheckoutSession(id: string): Promise<string | null> {
  try {
    await stripe.checkout.sessions.expire(id)
    return null
  } catch (error) {
    const { status, mode, customer } = await stripe.checkout.sessions.retrieve(id)
    if (status === 'expired') return null
    if (status !== 'complete' || (mode === 'subscription' && customer === null)) throw error
    return customer && stripeIdOf(customer)
  }
}

/**
 * Ends one subscription at once. Null when it has ended, now or before; the
 * error when Stripe refused and it goes on. Throws when that cannot be told.
 */
export async function endSubscription(id: string): Promise<unknown> {
  try {
    await stripe.subscriptions.cancel(id)
    return null
  } catch (error) {
    if (isMissingAtStripe(error)) return null
    return hasEnded(await stripe.subscriptions.retrieve(id)) ? null : error
  }
}
