import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { eq } from 'drizzle-orm'
import { applyCheckoutPlan, periodEndDate, syncSubscriptionPlan } from '@/server/stripe-plan'
import { stripe } from '@/lib/stripe'
import { db } from '@/db'
import { users } from '@/db/schema'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import { hasEnded } from '@/server/stripe-account'
import { creditUnlessGone, endIfAccountGone, isAccountGone } from '@/server/stripe-account-gone'
import { creditTokens } from '@/server/stripe-credit'
import { renewalPriceIds } from '@/server/stripe-invoice'
import { ACCOUNT_GONE, subscriptionUser } from '@/server/stripe-subscription-user'

type CheckoutTier = 'starter' | 'growth' | 'pro'
type Plan = CheckoutTier | 'comped'

const COMPED_PLAN = 'comped' satisfies Plan

const TIER_CREDITS: Readonly<Record<Plan, number>> = {
  starter: 200,
  growth: 600,
  pro: 1500,
  comped: 1500,
}

// The tiers a checkout session can carry (src/app/api/stripe/checkout/route.ts
// sets one of these). `comped` is granted in-app, never through checkout.
const CHECKOUT_TIERS: readonly string[] = ['starter', 'growth', 'pro'] satisfies CheckoutTier[]

function isCheckoutTier(tier: string): tier is CheckoutTier {
  return CHECKOUT_TIERS.includes(tier)
}

// Own keys only: a plan such as `constructor` must not read Object.prototype.
function isPlan(plan: string): plan is Plan {
  return Object.hasOwn(TIER_CREDITS, plan)
}

// The one invoice billing reason invoice.paid credits: a renewal. The first
// period is credited by checkout.session.completed instead (Stripe may deliver
// the two in either order, and its first invoice can arrive before the account
// is linked to the customer or has its plan). A plan change's proration invoice
// (`subscription_update`), a manual invoice and the rest are not a new period:
// they credit nothing, and the new tier's grant arrives with the next renewal.
const CREDITED_BILLING_REASON: Stripe.Invoice.BillingReason = 'subscription_cycle'

// Billing reasons that may hide a renewal the webhook cannot recognise (no
// reason at all, or the legacy catch-all), so skipping one is a warning.
const SUSPECT_BILLING_REASONS: readonly (string | null)[] = [null, 'subscription']

// A checkout pays out its credit only once Stripe has the money (or none was due).
const CREDITABLE_PAYMENT_STATUSES: readonly string[] = [
  'paid',
  'no_payment_required',
] satisfies Stripe.Checkout.Session.PaymentStatus[]

function tierForPrice(priceId: string | undefined): CheckoutTier | undefined {
  const tierByPrice: Readonly<Record<string, CheckoutTier>> = {
    [env.STRIPE_PRICE_ID_STARTER]: 'starter',
    [env.STRIPE_PRICE_ID_GROWTH]: 'growth',
    [env.STRIPE_PRICE_ID_PRO]: 'pro',
  }
  return priceId && Object.hasOwn(tierByPrice, priceId) ? tierByPrice[priceId] : undefined
}

function isPaid(session: Stripe.Checkout.Session, eventId: string): boolean {
  if (CREDITABLE_PAYMENT_STATUSES.includes(session.payment_status)) return true
  logger.warn(
    {
      event: 'stripe_checkout_unpaid',
      paymentStatus: session.payment_status,
      stripeEventId: eventId,
    },
    'Stripe checkout not paid; not credited',
  )
  return false
}

async function getUserByCustomerId(
  customerId: string,
): Promise<{ id: string; plan: string | null } | undefined> {
  const [user] = await db
    .select({ id: users.id, plan: users.plan })
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1)
  return user
}

// The tier an invoice renewed. One that renewed more than one known plan was paid
// for each of them, so its one grant is the largest of theirs.
async function billedTier(invoice: Stripe.Invoice): Promise<CheckoutTier | undefined> {
  const tiers = (await renewalPriceIds(invoice)).map(tierForPrice)
  return tiers
    .filter((tier) => tier !== undefined)
    .sort((a, b) => TIER_CREDITS[b] - TIER_CREDITS[a])[0]
}

// The webhook endpoint's API version decides the payload shape: basil and
// later carry the subscription under `parent.subscription_details`, older
// versions at the top level.
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | undefined {
  const ref =
    invoice.parent?.subscription_details?.subscription ??
    (invoice as { subscription?: string | null }).subscription
  if (!ref) return undefined
  return typeof ref === 'string' ? ref : ref.id
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const body = await req.text()
  const sig = req.headers.get('stripe-signature')

  if (!sig) {
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
  }

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, sig, env.STRIPE_WEBHOOK_SECRET)
  } catch {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session
    const userId = session.client_reference_id
    const customerId = session.customer as string | null
    const subscriptionId = (session.subscription as string | null | undefined) ?? null
    const { metadata } = session

    if (!userId) {
      logger.warn(
        { event: 'stripe_checkout_no_account', stripeEventId: event.id },
        'Stripe checkout that names no account; ignored',
      )
      return NextResponse.json({ received: true })
    }

    // Before the tier: what happens to the subscription does not depend on it.
    const subject = { stripeEventId: event.id, subscriptionId }
    if (await isAccountGone(userId)) {
      await endIfAccountGone(subject)
      return NextResponse.json({ received: true })
    }

    if (session.mode === 'subscription' && metadata?.tier) {
      const { tier } = metadata
      // Acknowledged (200) so Stripe stops retrying, but nothing is written.
      if (!isCheckoutTier(tier)) {
        logger.warn(
          { event: 'stripe_unknown_tier', tier, stripeEventId: event.id },
          'Stripe checkout tier unknown; ignored',
        )
        return NextResponse.json({ received: true })
      }
      await applyCheckoutPlan(
        {
          userId,
          customerId,
          subscriptionId,
          tier,
          paid: CREDITABLE_PAYMENT_STATUSES.includes(session.payment_status),
          stripeEventId: event.id,
        },
        tierForPrice,
      )

      // The first period's grant, at the tier this checkout bought. Keyed on
      // the session, so a resend never pays it twice.
      if (isPaid(session, event.id)) {
        await creditUnlessGone(userId, subject, () =>
          creditTokens(event, userId, TIER_CREDITS[tier], 'monthly_grant'),
        )
      }
    }

    if (session.mode === 'payment' && metadata?.credits) {
      const credits = parseInt(metadata.credits, 10)
      if (credits > 0 && isPaid(session, event.id)) {
        await creditUnlessGone(userId, subject, () =>
          creditTokens(event, userId, credits, 'purchase'),
        )
      }
    }
  }

  if (event.type === 'invoice.paid') {
    const invoice = event.data.object as Stripe.Invoice
    const billingReason = invoice.billing_reason
    if (billingReason !== CREDITED_BILLING_REASON) {
      const fields = {
        event: 'stripe_invoice_not_credited',
        billingReason,
        stripeEventId: event.id,
      }
      const message = 'Invoice paid is not a renewal; not credited'
      if (SUSPECT_BILLING_REASONS.includes(billingReason)) logger.warn(fields, message)
      else logger.info(fields, message)
      return NextResponse.json({ received: true })
    }
    const subscriptionId = invoiceSubscriptionId(invoice)
    const subscription = subscriptionId
      ? await stripe.subscriptions.retrieve(subscriptionId)
      : undefined
    const subject = { stripeEventId: event.id, subscriptionId: subscriptionId ?? null }

    const linked = await getUserByCustomerId(invoice.customer as string)
    const user = linked ?? (await subscriptionUser(subscription))
    if (user === ACCOUNT_GONE) {
      await endIfAccountGone(subject)
      return NextResponse.json({ received: true })
    }
    if (!user) {
      logger.warn(
        { event: 'stripe_invoice_no_account', stripeEventId: event.id },
        'Invoice paid for a customer with no account; not credited',
      )
      return NextResponse.json({ received: true })
    }

    // The tier the invoice renewed decides the grant: a renewal can be paid
    // late, after an upgrade, and past_due clears users.plan before a retried
    // renewal is paid. Then the subscription's current price, for an invoice
    // with no renewal line on a known price, then users.plan of the linked
    // customer; another person's plan says nothing about this subscription. A
    // comped account keeps its comped grant.
    const item = subscription?.items.data[0]
    const plan =
      user.plan === COMPED_PLAN
        ? COMPED_PLAN
        : ((await billedTier(invoice)) ??
          tierForPrice(item?.price?.id) ??
          (linked ? user.plan : null))
    if (plan === null || !isPlan(plan)) {
      logger.warn(
        { event: 'stripe_unknown_plan', plan, stripeEventId: event.id },
        'Invoice paid with no known tier; not credited',
      )
      return NextResponse.json({ received: true })
    }

    const credited = await creditUnlessGone(user.id, subject, () =>
      creditTokens(event, user.id, TIER_CREDITS[plan], 'monthly_grant'),
    )
    if (!credited) return NextResponse.json({ received: true })

    // An invoice paid after its subscription ended (an open invoice settled
    // late) still credits the period it paid for, but never moves the reset
    // date into the past. The date is the linked customer's own.
    const resetAt = periodEndDate(item)
    if (linked && resetAt && resetAt.getTime() > Date.now()) {
      await db.update(users).set({ tokenResetAt: resetAt }).where(eq(users.id, user.id))
    }
  }

  if (
    event.type === 'customer.subscription.updated' ||
    event.type === 'customer.subscription.deleted'
  ) {
    const subscription = event.data.object
    const linked = await syncSubscriptionPlan(subscription, tierForPrice)
    if (!linked && !hasEnded(subscription)) {
      await endIfAccountGone({ stripeEventId: event.id, subscriptionId: subscription.id })
    }
  }

  return NextResponse.json({ received: true })
}
