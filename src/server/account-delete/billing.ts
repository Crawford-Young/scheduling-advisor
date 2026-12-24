// The billing half of deleting an account: it runs first, and the account is
// only deleted once this answers `ok`. Plain server module: the caller loads
// the person from the signed-in user's own row.
import 'server-only'

import type Stripe from 'stripe'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { stripe } from '@/lib/stripe'
import {
  chargeableSubscriptions,
  isMissingAtStripe,
  openCheckoutSessions,
  stripeCustomerIds,
  type StripePerson,
} from '@/server/stripe-account'

/** The person waits for this; the page's server actions may run for 60 s. */
export const BILLING_TIMEOUT_MS = 30_000

/** A pass that finds something to do is followed by another that checks. */
const MAX_PASSES = 3

/** What a failed run did: `unsure` when a cancel was sent and its outcome is unknown. */
export type EndedBeforeFailure = 'none' | 'some' | 'unsure'

export type BillingResult =
  | { readonly ok: true; readonly ended: boolean }
  | { readonly ok: false; readonly ended: EndedBeforeFailure }

interface Run {
  ended: EndedBeforeFailure
  /** Set once the caller has its answer: nothing more is written after that. */
  stopped: boolean
}

class BillingNotEndedError extends Error {
  override readonly name = 'BillingNotEndedError'
}

/** Call right before a write to Stripe. */
function assertRunning(run: Run): void {
  if (run.stopped) throw new BillingNotEndedError('stopped')
}

/** Closes one checkout page. Answers the customer of one that was paid first. */
async function closeSession(run: Run, id: string): Promise<string | null> {
  assertRunning(run)
  try {
    await stripe.checkout.sessions.expire(id)
    return null
  } catch (error) {
    const { status, customer } = await stripe.checkout.sessions.retrieve(id)
    if (status === 'open') throw error
    return typeof customer === 'string' ? customer : (customer?.id ?? null)
  }
}

/** Whether a subscription whose cancel failed has ended all the same. */
async function hasEnded(id: string): Promise<boolean> {
  return (await stripe.subscriptions.retrieve(id)).status === 'canceled'
}

/** Ends one subscription now. Returns only once it has ended. */
async function cancelSubscription(run: Run, { id }: Stripe.Subscription): Promise<void> {
  assertRunning(run)
  const before = run.ended
  // Unknown from here until Stripe has answered.
  run.ended = 'unsure'
  try {
    await stripe.subscriptions.cancel(id)
  } catch (error) {
    if (!isMissingAtStripe(error) && !(await hasEnded(id))) {
      run.ended = before
      throw error
    }
  }
  run.ended = 'some'
}

/**
 * Closes the open checkout pages, then ends every subscription, and repeats
 * until a pass finds neither: that last pass is what shows nothing is open
 * right before the account goes.
 */
async function endEverything(run: Run, person: StripePerson): Promise<void> {
  const paidMeanwhile = new Set<string>()
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const sessions = await openCheckoutSessions(person)
    for (const { id } of sessions) {
      const customer = await closeSession(run, id)
      if (customer !== null) paidMeanwhile.add(customer)
    }
    const customers = [...(await stripeCustomerIds(person)), ...paidMeanwhile]
    const subscriptions = await chargeableSubscriptions(customers)
    for (const subscription of subscriptions) await cancelSubscription(run, subscription)
    if (sessions.length === 0 && subscriptions.length === 0) return
  }
  throw new BillingNotEndedError('still open')
}

/**
 * Makes sure nothing at Stripe can charge this person again. Never throws, and
 * gives up after `BILLING_TIMEOUT_MS`. Safe to run again: what has ended stays
 * ended. A failure is logged by class name only, as Stripe's messages can
 * carry an address.
 */
export async function endBilling(person: StripePerson): Promise<BillingResult> {
  const run: Run = { ended: 'none', stopped: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  const gaveUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BillingNotEndedError('timeout')), BILLING_TIMEOUT_MS)
  })
  try {
    await Promise.race([endEverything(run, person), gaveUp])
    return { ok: true, ended: run.ended !== 'none' }
  } catch (error) {
    // The answer is fixed here, so a late one from Stripe cannot change it.
    const { ended } = run
    run.stopped = true
    logger.warn(
      { event: 'account_billing_not_ended', userId: person.id, ended, errorName: errorName(error) },
      'Account not deleted; its billing could not be ended',
    )
    return { ok: false, ended }
  } finally {
    clearTimeout(timer)
  }
}
