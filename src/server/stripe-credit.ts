import 'server-only'
import { eq, notExists, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import { tokenLedger } from '@/db/schema'
import { stripeEventLedgerId, stripeObjectLedgerId } from '@/lib/stripe-ledger-id'

// A plain module (never 'use server'): the credit a Stripe payment writes.

type PaidEvent = Stripe.CheckoutSessionCompletedEvent | Stripe.InvoicePaidEvent
type LedgerRow = typeof tokenLedger.$inferSelect

/**
 * Credits a payment once. Stripe can deliver one event many times and send two
 * events for one object, so the row's id comes from the event type and the
 * checkout session or invoice, and a taken id adds nothing. Older rows are keyed
 * on the event id: the same statement adds nothing for an event that has one.
 */
export async function creditTokens(
  event: PaidEvent,
  userId: string,
  amount: number,
  type: LedgerRow['type'],
): Promise<void> {
  const id = stripeObjectLedgerId(event.type, event.data.object.id)
  const creditedByEvent = db
    .select({ id: tokenLedger.id })
    .from(tokenLedger)
    .where(eq(tokenLedger.id, stripeEventLedgerId(event.id)))
  await db
    .insert(tokenLedger)
    .select((qb) =>
      qb
        .select({
          id: sql<string>`${id}::uuid`.as('id'),
          userId: sql<string>`${userId}::text`.as('user_id'),
          type: sql<LedgerRow['type']>`${type}::text`.as('type'),
          amount: sql<number>`${amount}::integer`.as('amount'),
          createdAt: sql<Date>`now()`.as('created_at'),
        })
        .from(sql`(select 1) as payment`)
        .where(notExists(creditedByEvent)),
    )
    .onConflictDoNothing({ target: tokenLedger.id })
}
