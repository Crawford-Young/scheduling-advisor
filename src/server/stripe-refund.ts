import 'server-only'
import { eq, inArray, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import { tokenLedger, users } from '@/db/schema'
import { logger } from '@/lib/logger'
import { stripe } from '@/lib/stripe'
import { stripeObjectLedgerId, stripeRefundLedgerId } from '@/lib/stripe-ledger-id'
import { tokenBalanceOf } from '@/server/queries/tokens'
import { invoiceSubscriptionId } from '@/server/stripe-invoice'

// A plain module (never 'use server'): a payment that went back to the person,
// by a full refund or a lost dispute, takes its credit with it.

type ReturnEvent = Stripe.ChargeRefundedEvent | Stripe.ChargeDisputeClosedEvent
type LedgerRow = typeof tokenLedger.$inferSelect

// Stripe's `charge.refunded` also tells of a refund of a part, and a dispute
// closes when it is won too: neither takes anything back.
function isMoneyGone(event: ReturnEvent): boolean {
  return event.type === 'charge.refunded'
    ? event.data.object.refunded
    : event.data.object.status === 'lost'
}

async function checkoutLedgerIds(
  of: Readonly<{ payment_intent: string } | { subscription: string }>,
): Promise<string[]> {
  const { data } = await stripe.checkout.sessions.list(of)
  return data.map(({ id }) => stripeObjectLedgerId('checkout.session.completed', id))
}

/**
 * The ids a payment's credit can have in the ledger: under the checkout it paid,
 * or under the invoice. A subscription's first invoice is credited under its
 * checkout. Throws when Stripe cannot be read.
 */
async function creditIdsOf(paymentIntent: string): Promise<string[]> {
  const [checkouts, payments] = await Promise.all([
    checkoutLedgerIds({ payment_intent: paymentIntent }),
    stripe.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntent },
      expand: ['data.invoice'],
    }),
  ])
  const invoices = await Promise.all(
    payments.data.map(async ({ invoice }) => {
      // Only an id: Stripe did not expand it, so what it credited is not known.
      if (typeof invoice === 'string') throw new Error('Stripe sent an invoice payment unexpanded')
      if (invoice.deleted) return []
      const subscription = invoiceSubscriptionId(invoice)
      return invoice.billing_reason === 'subscription_create' && subscription
        ? checkoutLedgerIds({ subscription })
        : [stripeObjectLedgerId('invoice.paid', invoice.id)]
    }),
  )
  return [...checkouts, ...invoices.flat()]
}

/**
 * Takes a credit back once: its amount, or the whole balance when that is less,
 * so the balance never ends below zero here. The lock on the person's row holds
 * off every other write to their ledger (its foreign key needs that row), so the
 * insert reads a balance nothing changes under it. With nothing left it writes a
 * zero, so a later delivery cannot take from tokens bought since.
 */
async function takeBack(credit: Pick<LedgerRow, 'id' | 'userId'>): Promise<void> {
  const id = stripeRefundLedgerId(credit.id)
  const balance = tokenBalanceOf(credit.userId)
  await db.batch([
    db.select({ id: users.id }).from(users).where(eq(users.id, credit.userId)).for('update'),
    db
      .insert(tokenLedger)
      .select((qb) =>
        qb
          .select({
            id: sql<string>`${id}::uuid`.as('id'),
            userId: tokenLedger.userId,
            type: sql<LedgerRow['type']>`'refund'`.as('type'),
            amount: sql<number>`-least(${tokenLedger.amount}, greatest(${balance}, 0))::integer`.as(
              'amount',
            ),
            createdAt: sql<Date>`now()`.as('created_at'),
          })
          .from(tokenLedger)
          .where(eq(tokenLedger.id, credit.id)),
      )
      .onConflictDoNothing({ target: tokenLedger.id }),
  ])
}

/**
 * For a refund or a closed dispute: takes back what the payment credited. The
 * ledger's own row says whose it was and how much, so a payment this database
 * never credited changes nothing and is logged. Throws when Stripe or the
 * database cannot be read, so that Stripe sends the event again.
 */
export async function takeBackCredit(event: ReturnEvent): Promise<void> {
  if (!isMoneyGone(event)) return
  const intent = event.data.object.payment_intent
  const ids = intent ? await creditIdsOf(typeof intent === 'string' ? intent : intent.id) : []
  const credits = await db
    .select({ id: tokenLedger.id, userId: tokenLedger.userId })
    .from(tokenLedger)
    .where(inArray(tokenLedger.id, ids))
  if (credits.length === 0) {
    logger.warn(
      { event: 'stripe_refund_no_credit', stripeEventId: event.id },
      'Stripe payment returned with no matching credit found; nothing taken back',
    )
  }
  for (const credit of credits) await takeBack(credit)
}
