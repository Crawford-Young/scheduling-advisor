// Deleting an account, start to end. Plain server module, never 'use server':
// the action passes the userId it got from auth().
import 'server-only'

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { oauthTokens, users } from '@/db/schema'
import { isDeletionConfirmed } from '@/lib/account-delete-confirmation'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import { endBilling, type EndedBeforeFailure } from '@/server/account-delete/billing'
import { prepareGoogleRevoke } from '@/server/account-delete/google'
import { clearAccountRedis } from '@/server/account-delete/redis'
import { deleteAccountRows } from '@/server/account-delete/rows'
import { dealEmailHash } from '@/server/deal-email-hash'

export type DeleteAccountResult =
  /** `notice`: something the person should still know, shown once the account is gone. */
  | { readonly status: 'deleted'; readonly notice?: string }
  | { readonly status: 'mismatch' }
  /** Nothing was deleted; `ended` says what happened to their subscriptions. */
  | { readonly status: 'billing_failed'; readonly ended: EndedBeforeFailure }
  /** The account is still there. Running it again picks up where this stopped. */
  | { readonly status: 'not_deleted'; readonly subscriptionEnded: boolean }

function notDeleted(
  userId: string,
  subscriptionEnded: boolean,
  error: unknown,
): DeleteAccountResult {
  logger.error(
    { event: 'account_not_deleted', userId, errorName: errorName(error) },
    'Account not deleted',
  )
  return { status: 'not_deleted', subscriptionEnded }
}

/** The hash their deals are kept under, or null: the deletion goes on without it. */
function hashOrNull(email: string): string | null {
  try {
    return dealEmailHash(email)
  } catch (error) {
    reportError(error)
    return null
  }
}

/**
 * Ends the person's billing, then deletes their account and what is in it (a
 * deal they had stays as a hash: `deleteAccountRows`), then their Google
 * access. The order is the contract: nothing is deleted while something could
 * still charge them, and Google and Redis go last because neither can fail the
 * deletion.
 * Never throws.
 */
export async function deleteAccount(userId: string, typed: string): Promise<DeleteAccountResult> {
  let subscriptionEnded = false
  try {
    const person = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { username: true, email: true, stripeCustomerId: true },
    })
    if (!person) return { status: 'deleted' }
    if (!isDeletionConfirmed(person.username, typed)) return { status: 'mismatch' }
    // Read now: these rows go with the account, and Redis is keyed on them.
    const accessTokens = await db
      .select({ id: oauthTokens.id })
      .from(oauthTokens)
      .where(and(eq(oauthTokens.userId, userId), eq(oauthTokens.kind, 'access')))

    const { email, stripeCustomerId } = person
    const billing = await endBilling({ id: userId, email, stripeCustomerId })
    if (!billing.ok) return { status: 'billing_failed', ended: billing.ended }
    subscriptionEnded = billing.ended

    // A step that needs the person's rows reads them here. What it does with
    // them waits until the account is gone, so a failed delete changes nothing.
    const revokeAtGoogle = await prepareGoogleRevoke(userId)

    // False means the account went in the meantime, which is what was asked.
    await deleteAccountRows(userId, hashOrNull(email))

    // Nothing below can throw: the account is gone, and the answer must say so.
    // Each has its own limit, and they run together: the page's own is not far off.
    const [notice] = await Promise.all([
      revokeAtGoogle(),
      clearAccountRedis(
        userId,
        accessTokens.map(({ id }) => id),
      ),
    ])
    return { status: 'deleted', ...(notice !== undefined && { notice }) }
  } catch (error) {
    return notDeleted(userId, subscriptionEnded, error)
  }
}
