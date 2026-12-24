import 'server-only'
import type Stripe from 'stripe'
import { stripe } from '@/lib/stripe'
import { reportError } from '@/lib/report-error'
import {
  chargeableSubscriptions,
  isMissingAtStripe,
  openCheckoutSessions,
  stripeCustomerIds,
  type StripePerson,
} from '@/server/stripe-account'
import { linkStripeCustomer, stripeIdOf } from '@/server/stripe-person'

// A plain module (never 'use server'): opens a subscription checkout for one
// person, who can have one subscription.
//
// Requests at the same time need no lock. Each one first creates its session,
// then expires every other open one of this person, then looks for a
// subscription. Of any two sessions, the request of the LATER one lists after
// both exist, so it either expires the earlier one, or finds it already expired,
// or already paid; a paid one shows in the last look, and then the later session
// is expired too. A session whose state is not certain ends the request with no
// address. So whenever an address is handed out, no older session of this person
// can still be paid. Two requests can expire each other's session: both then
// answer `unavailable`, and the person tries again.

export type CheckoutOutcome =
  | { readonly status: 'open'; readonly url: string | null }
  /** They have a subscription that can charge: it is changed in the billing portal. */
  | { readonly status: 'subscribed' }
  /** Nothing was handed out; trying again is safe. */
  | { readonly status: 'unavailable' }

/** What the route decides; the person, their customer and the mode are set here. */
export type SubscriptionCheckoutParams = Omit<
  Stripe.Checkout.SessionCreateParams,
  'mode' | 'customer' | 'customer_email' | 'client_reference_id' | 'subscription_data'
>

/**
 * Makes a customer and links it to the person's row. The key holds the customer
 * it takes the place of, so requests at the same time get the same one, and one
 * that went away at Stripe is not answered again.
 */
async function addCustomer(person: StripePerson): Promise<string> {
  const customer = await stripe.customers.create(
    { email: person.email, metadata: { userId: person.id } },
    { idempotencyKey: `customer:${person.id}:${person.stripeCustomerId ?? 'first'}` },
  )
  return linkStripeCustomer(person, customer.id)
}

async function createSession(
  person: StripePerson,
  params: SubscriptionCheckoutParams,
): Promise<{ readonly id: string; readonly customer: string }> {
  const createFor = async (customer: string): Promise<{ id: string; customer: string }> => {
    const session = await stripe.checkout.sessions.create({
      ...params,
      mode: 'subscription',
      client_reference_id: person.id,
      customer,
      subscription_data: { metadata: { userId: person.id } },
    })
    return { id: session.id, customer }
  }
  const customer = person.stripeCustomerId ?? (await addCustomer(person))
  try {
    return await createFor(customer)
  } catch (error) {
    if (!isMissingAtStripe(error) || error.param !== 'customer') throw error
    return createFor(await addCustomer({ ...person, stripeCustomerId: customer }))
  }
}

/**
 * Expires this person's open subscription checkouts other than `keep`, never a
 * pack's. Answers the customers of those that completed before they could be
 * expired; throws when one may still be open.
 */
async function expireOthers(person: StripePerson, keep: string): Promise<string[]> {
  const completedFor: string[] = []
  for (const { id, mode } of await openCheckoutSessions(person)) {
    if (id === keep || mode !== 'subscription') continue
    try {
      await stripe.checkout.sessions.expire(id)
    } catch (error) {
      const { status, customer } = await stripe.checkout.sessions.retrieve(id)
      if (status === 'expired') continue
      if (status !== 'complete' || customer === null) throw error
      completedFor.push(stripeIdOf(customer))
    }
  }
  return completedFor
}

/** Best effort: its address was never handed out, and the next checkout expires it. */
async function expireOwn(id: string): Promise<void> {
  try {
    await stripe.checkout.sessions.expire(id)
  } catch (error) {
    reportError(error)
  }
}

/** Never throws for Stripe: every failure is reported and answers `unavailable`. */
export async function openSubscriptionCheckout(
  person: StripePerson,
  params: SubscriptionCheckoutParams,
): Promise<CheckoutOutcome> {
  let created: string | null = null
  try {
    const known = await stripeCustomerIds(person)
    if ((await chargeableSubscriptions(known)).length > 0) return { status: 'subscribed' }

    const { id, customer } = await createSession(person, params)
    created = id
    const completedFor = await expireOthers(person, id)
    const customers = [
      ...(await stripeCustomerIds({ ...person, stripeCustomerId: customer })),
      ...completedFor,
    ]
    if ((await chargeableSubscriptions(customers)).length > 0) {
      await expireOwn(id)
      return { status: 'subscribed' }
    }

    const { status, url } = await stripe.checkout.sessions.retrieve(id)
    if (status === 'open') return { status: 'open', url }
    // A later request expired it, and may have been paid since.
    const paidSince = await chargeableSubscriptions(customers)
    return { status: paidSince.length > 0 ? 'subscribed' : 'unavailable' }
  } catch (error) {
    reportError(error)
    if (created !== null) await expireOwn(created)
    return { status: 'unavailable' }
  }
}
