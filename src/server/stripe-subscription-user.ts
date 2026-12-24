import 'server-only'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/db'
import { users } from '@/db/schema'
import { sqlStateOf, unwrapQueryError } from '@/lib/db-errors'
import { stripe } from '@/lib/stripe'

// A plain module (never 'use server'): whose subscription a renewal is for when
// no account carries its Stripe customer.

/** The subscription names a user whose account no longer exists. */
export const ACCOUNT_GONE = 'account-gone'

const FOREIGN_KEY_VIOLATION = '23503'

/** The user id checkout put on the subscription, or on the session that made it. */
async function subscriptionUserId(subscription: Stripe.Subscription): Promise<string | null> {
  if (subscription.metadata.userId) return subscription.metadata.userId
  const sessions = await stripe.checkout.sessions.list({ subscription: subscription.id })
  return sessions.data[0]?.client_reference_id ?? null
}

/**
 * The person a subscription belongs to by the user id it carries, never by email.
 * Null when it carries none. Throws when Stripe or the database cannot be read:
 * a later delivery can answer then.
 */
export async function subscriptionUser(
  subscription: Stripe.Subscription | undefined,
): Promise<{ id: string; plan: string | null } | typeof ACCOUNT_GONE | null> {
  const userId = subscription ? await subscriptionUserId(subscription) : null
  if (!userId) return null
  const [user] = await db
    .select({ id: users.id, plan: users.plan })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return user ?? ACCOUNT_GONE
}

/** Whether a credit was refused because its account's row is gone. */
export function isMissingAccount(error: unknown): boolean {
  return sqlStateOf(unwrapQueryError(error)) === FOREIGN_KEY_VIOLATION
}
