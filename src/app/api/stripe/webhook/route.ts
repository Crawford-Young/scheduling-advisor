import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { eq } from 'drizzle-orm'
import { stripe } from '@/lib/stripe'
import { db } from '@/db'
import { users, tokenLedger } from '@/db/schema'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import { stripeEventLedgerId } from '@/lib/stripe-ledger-id'

type CheckoutTier = 'starter' | 'growth' | 'pro'
type Plan = CheckoutTier | 'comped'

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

// Stripe delivers an event at least once and can resend it, so the credit's
// ledger id comes from the event id: a second delivery hits the same primary
// key and inserts nothing. Each event pays out at most one credit.
async function creditTokens(
  eventId: string,
  userId: string,
  amount: number,
  type: 'monthly_grant' | 'purchase',
): Promise<void> {
  await db
    .insert(tokenLedger)
    .values({ id: stripeEventLedgerId(eventId), userId, type, amount })
    .onConflictDoNothing({ target: tokenLedger.id })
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
    const { metadata } = session

    if (!userId) return NextResponse.json({ received: true })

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
      const credits = TIER_CREDITS[tier]
      const subscriptionId = session.subscription as string | null
      let resetAt: Date | null = null

      if (subscriptionId) {
        const sub = await stripe.subscriptions.retrieve(subscriptionId)
        const periodEnd = sub.items.data[0]?.current_period_end
        resetAt = periodEnd != null ? new Date(periodEnd * 1000) : null
      }

      await db
        .update(users)
        .set({
          plan: tier,
          ...(customerId ? { stripeCustomerId: customerId } : {}),
          ...(resetAt ? { tokenResetAt: resetAt } : {}),
        })
        .where(eq(users.id, userId))

      await creditTokens(event.id, userId, credits, 'monthly_grant')
    }

    if (session.mode === 'payment' && metadata?.credits) {
      const credits = parseInt(metadata.credits, 10)
      if (credits > 0) {
        await creditTokens(event.id, userId, credits, 'purchase')
      }
    }
  }

  if (event.type === 'invoice.paid') {
    const invoice = event.data.object as Stripe.Invoice
    const customerId = invoice.customer as string
    const user = await getUserByCustomerId(customerId)
    if (!user?.plan) return NextResponse.json({ received: true })

    if (!isPlan(user.plan)) {
      logger.warn(
        { event: 'stripe_unknown_plan', plan: user.plan, stripeEventId: event.id },
        'Invoice paid for an unknown plan; not credited',
      )
      return NextResponse.json({ received: true })
    }

    await creditTokens(event.id, user.id, TIER_CREDITS[user.plan], 'monthly_grant')

    const subscriptionId = invoiceSubscriptionId(invoice)
    if (subscriptionId) {
      const sub = await stripe.subscriptions.retrieve(subscriptionId)
      const periodEnd = sub.items.data[0]?.current_period_end
      if (periodEnd != null) {
        const resetAt = new Date(periodEnd * 1000)
        await db.update(users).set({ tokenResetAt: resetAt }).where(eq(users.id, user.id))
      }
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object as Stripe.Subscription
    const customerId = subscription.customer as string
    await db.update(users).set({ plan: null }).where(eq(users.stripeCustomerId, customerId))
  }

  if (event.type === 'customer.subscription.updated') {
    const subscription = event.data.object as Stripe.Subscription
    const customerId = subscription.customer as string
    const priceId = subscription.items.data[0]?.price.id

    const tierByPrice: Record<string, 'starter' | 'growth' | 'pro'> = {
      [env.STRIPE_PRICE_ID_STARTER]: 'starter',
      [env.STRIPE_PRICE_ID_GROWTH]: 'growth',
      [env.STRIPE_PRICE_ID_PRO]: 'pro',
    }
    const newTier = priceId ? tierByPrice[priceId] : undefined

    if (subscription.status === 'active' && newTier) {
      await db.update(users).set({ plan: newTier }).where(eq(users.stripeCustomerId, customerId))
    } else if (['canceled', 'past_due', 'paused'].includes(subscription.status)) {
      await db.update(users).set({ plan: null }).where(eq(users.stripeCustomerId, customerId))
    }
  }

  return NextResponse.json({ received: true })
}
