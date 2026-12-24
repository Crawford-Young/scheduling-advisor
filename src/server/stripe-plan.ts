import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import { users } from '@/db/schema'
import { logger } from '@/lib/logger'
import type { UserPlan } from '@/lib/plan'
import { stripe } from '@/lib/stripe'
import { chargeableSubscriptions } from '@/server/stripe-account'
import { stripeIdOf } from '@/server/stripe-person'

// A plain module (never 'use server'): which plan a Stripe event leaves on an
// account. Events come late, twice and in any order, so the plan is read from
// Stripe as it is NOW. Whoever writes a plan then reads Stripe again: a change
// before that read is seen there, and the event of a later one is handled after
// the write. So the last write is the plan of the last change, in any order.
// A Stripe error is thrown on: the route fails and Stripe sends the event again.

/** The plan a price sells here, if it sells one. */
export type TierForPrice = (priceId: string | undefined) => NonNullable<UserPlan> | undefined

/** The statuses that give their plan. */
const LIVE_STATUSES: readonly string[] = [
  'active',
  'trialing',
] satisfies Stripe.Subscription.Status[]

/** The statuses that take the plan away, unless another subscription gives one. */
const LAPSED_STATUSES: readonly string[] = [
  'canceled',
  'past_due',
  'paused',
] satisfies Stripe.Subscription.Status[]

/** A subscription whose first payment was never made gave no plan to take away. */
const NEVER_STARTED_STATUSES: readonly string[] = [
  'incomplete',
  'incomplete_expired',
] satisfies Stripe.Subscription.Status[]

/** Given by hand, not by Stripe: no subscription event changes it. */
const COMPED_PLAN = 'comped' satisfies UserPlan

/** Writes before the event is given back to Stripe to send again. */
const MAX_PLAN_WRITES = 3

const MS_PER_SECOND = 1000

interface PeriodItem {
  readonly current_period_end?: number
}

/** Stripe timestamps are Unix seconds. */
export function periodEndDate(item: PeriodItem | undefined): Date | null {
  return item?.current_period_end != null ? new Date(item.current_period_end * MS_PER_SECOND) : null
}

export function isLive({ status }: Stripe.Subscription): boolean {
  return LIVE_STATUSES.includes(status)
}

function tierOf(subscription: Stripe.Subscription, tierForPrice: TierForPrice): UserPlan {
  return tierForPrice(subscription.items.data[0]?.price?.id) ?? null
}

/**
 * The plan the customer of `subscription` has at Stripe now: the one of their
 * newest live subscription on a known price, null when `subscription` lapsed or
 * ended, by what it says itself or by now. Undefined when neither says anything.
 */
async function planNow(
  subscription: Stripe.Subscription,
  tierForPrice: TierForPrice,
): Promise<UserPlan | undefined> {
  const current = await chargeableSubscriptions([stripeIdOf(subscription.customer)])
  const [tier] = current
    .filter(isLive)
    .sort((a, b) => b.created - a.created)
    .map((live) => tierOf(live, tierForPrice))
    .filter((known) => known !== null)
  if (tier) return tier
  const unpriced = current.find(isLive)
  if (unpriced) {
    logger.warn(
      { event: 'stripe_subscription_unknown_price', subscriptionId: unpriced.id },
      'Stripe subscription on a price with no known tier; it gives no plan',
    )
  }

  // Not in the list: it has ended.
  const status = current.find(({ id }) => id === subscription.id)?.status ?? 'canceled'
  if (LAPSED_STATUSES.includes(subscription.status)) return null
  if (NEVER_STARTED_STATUSES.includes(subscription.status)) return undefined
  return LAPSED_STATUSES.includes(status) ? null : undefined
}

/** Writes the plan of now until a read answers what the row `held` or was given last. */
async function settlePlan(
  subscription: Stripe.Subscription,
  held: UserPlan,
  tierForPrice: TierForPrice,
): Promise<void> {
  let written = held
  for (let count = 0; count < MAX_PLAN_WRITES; count += 1) {
    const plan = await planNow(subscription, tierForPrice)
    if (plan === undefined || plan === written) return
    await db
      .update(users)
      .set({ plan })
      .where(
        and(
          eq(users.stripeCustomerId, stripeIdOf(subscription.customer)),
          sql`${users.plan} is distinct from ${COMPED_PLAN}`,
        ),
      )
    written = plan
  }
  throw new Error('The plan at Stripe kept changing')
}

/**
 * Handles `customer.subscription.updated` and `.deleted`; `subscription` is the
 * event's. Answers whether an account has its customer.
 */
export async function syncSubscriptionPlan(
  subscription: Stripe.Subscription,
  tierForPrice: TierForPrice,
): Promise<boolean> {
  const [account] = await db
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.stripeCustomerId, stripeIdOf(subscription.customer)))
    .limit(1)
  if (!account) return false
  if (account.plan !== COMPED_PLAN) await settlePlan(subscription, account.plan, tierForPrice)
  return true
}

/** Links an account that has no customer yet, so its billing portal and later invoices find it. */
async function linkIfNone(userId: string, customerId: string | null): Promise<void> {
  if (customerId === null) return
  await db
    .update(users)
    .set({ stripeCustomerId: customerId })
    .where(and(eq(users.id, userId), isNull(users.stripeCustomerId)))
}

/** Whether the row's customer is another one, with a live subscription newer than this. */
async function isSuperseded(
  userId: string,
  customerId: string,
  subscription: Stripe.Subscription,
): Promise<boolean> {
  const [account] = await db
    .select({ customer: users.stripeCustomerId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (!account?.customer || account.customer === customerId) return false
  const others = await chargeableSubscriptions([account.customer])
  return others.some((other) => isLive(other) && other.created > subscription.created)
}

export interface CompletedCheckout {
  readonly userId: string
  readonly customerId: string | null
  readonly subscriptionId: string | null
  /** The tier the session sold; the plan when the subscription's price is unknown. */
  readonly tier: NonNullable<UserPlan>
  readonly paid: boolean
  readonly stripeEventId: string
}

/**
 * Gives an account the plan, customer and reset date of a completed
 * subscription checkout. Credits are the caller's.
 */
export async function applyCheckoutPlan(
  checkout: CompletedCheckout,
  tierForPrice: TierForPrice,
): Promise<void> {
  const { userId, customerId, subscriptionId, tier, paid, stripeEventId } = checkout
  if (!paid) return linkIfNone(userId, customerId)

  // The plan and reset date come from the subscription as it is NOW, not the
  // session's metadata: Stripe can deliver or resend this event long after a
  // portal plan change or a cancellation.
  const subscription = subscriptionId ? await stripe.subscriptions.retrieve(subscriptionId) : null
  if (subscription && !isLive(subscription)) {
    logger.warn(
      {
        event: 'stripe_checkout_subscription_inactive',
        status: subscription.status,
        stripeEventId,
      },
      'Stripe checkout for a subscription no longer active; plan not set',
    )
    await linkIfNone(userId, customerId)
    // An earlier delivery can have set the plan and failed after that.
    await syncSubscriptionPlan(subscription, tierForPrice)
    return
  }

  // A session opened without a customer made its own, so its event can come after
  // that of a newer subscription at another customer, which stays linked.
  if (subscription && customerId && (await isSuperseded(userId, customerId, subscription))) {
    logger.info(
      { event: 'stripe_checkout_superseded', stripeEventId },
      'Stripe checkout older than the subscription of the linked customer; plan not set',
    )
    return
  }

  const plan = (subscription && tierOf(subscription, tierForPrice)) ?? tier
  const resetAt = periodEndDate(subscription?.items.data[0])
  await db
    .update(users)
    .set({
      plan,
      ...(customerId ? { stripeCustomerId: customerId } : {}),
      ...(resetAt ? { tokenResetAt: resetAt } : {}),
    })
    .where(eq(users.id, userId))
  if (!subscription) return

  // Until that write, an event about this customer found no account to change.
  const after = await stripe.subscriptions.retrieve(subscription.id)
  if (isLive(after) && (tierOf(after, tierForPrice) ?? tier) === plan) return
  await settlePlan(after, plan, tierForPrice)
}
