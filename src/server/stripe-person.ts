import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { users } from '@/db/schema'
import type { StripePerson } from '@/server/stripe-account'

// A plain module (never 'use server'): the billing side of one users row. The
// caller takes the user id from the session, never from the request.

/** The person as their own row has them, or null when there is no such user. */
export async function loadStripePerson(userId: string): Promise<StripePerson | null> {
  const [person] = await db
    .select({ id: users.id, email: users.email, stripeCustomerId: users.stripeCustomerId })
    .from(users)
    .where(eq(users.id, userId))
  return person ?? null
}

/**
 * Stores `customerId` as this person's, but only while the row still holds what
 * `person` was loaded with, and answers the customer the row holds afterwards:
 * of two requests at once, both go on with the same one.
 */
export async function linkStripeCustomer(
  person: StripePerson,
  customerId: string,
): Promise<string> {
  const unchanged =
    person.stripeCustomerId === null
      ? isNull(users.stripeCustomerId)
      : eq(users.stripeCustomerId, person.stripeCustomerId)
  await db
    .update(users)
    .set({ stripeCustomerId: customerId })
    .where(and(eq(users.id, person.id), unchanged))
  const linked = (await loadStripePerson(person.id))?.stripeCustomerId
  if (!linked) throw new Error('The account holds no Stripe customer')
  return linked
}

/** The id of a Stripe reference, which is an id or the expanded object. */
export function stripeIdOf(reference: string | { readonly id: string }): string {
  return typeof reference === 'string' ? reference : reference.id
}
