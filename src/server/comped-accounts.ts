import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { tokenLedger, users } from '@/db/schema'
import { reportError } from '@/lib/report-error'
import { uuidV5 } from '@/lib/uuid-v5'

// A plain module (never 'use server'): the comp for the emails listed in
// COMPED_EMAILS, run from Auth.js (src/auth.ts) with the signing-in user's own
// email, never a value the client sent. A new account's comes from the
// provider's profile; callbacks.signIn passes an existing account's STORED
// users.email, so a changed Google address is not picked up.
// events.createUser grants the comp to a new account; callbacks.signIn, which
// runs BEFORE a new account's row exists, covers accounts listed later and
// retries a failed one.
// A signup deal may already be credited by then: whether the comp is owed is
// read from the ledger's monthly_grant rows, never from the balance.

/** Tokens the comp credits, once per account. */
export const COMP_GRANT_TOKENS = 1500

// Fixed forever: a new namespace would let a second comp carry a new id.
const COMP_LEDGER_NAMESPACE = '9a0d6c41-5e2b-4f8a-b7c3-1e4f6a2d8b90'

/** The comp's ledger id, fixed per user, so two sign-ins at once write it once. */
export function compLedgerId(userId: string): string {
  return uuidV5(COMP_LEDGER_NAMESPACE, `comp:${userId}`)
}

/** COMPED_EMAILS (a comma list) as trimmed, lower-cased emails. */
export function parseCompedEmails(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set()
  return new Set(raw.split(',').map((email) => email.trim().toLowerCase()))
}

/**
 * For a listed email with an account: sets the plan to comped and, unless the
 * account already has a monthly_grant credit (an earlier comp, or a plan's
 * monthly grant), writes the comp. A no-op for anyone else. Never throws: a
 * throw in callbacks.signIn would refuse the sign-in, so an error is reported
 * and the next sign-in tries again.
 */
export async function grantCompIfListed(
  email: string | null | undefined,
  comped: ReadonlySet<string>,
): Promise<void> {
  try {
    await grantComp(email, comped)
  } catch (error) {
    reportError(error)
  }
}

async function grantComp(
  email: string | null | undefined,
  comped: ReadonlySet<string>,
): Promise<void> {
  if (!email || !comped.has(email.toLowerCase())) return
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  if (!user) return

  await db.update(users).set({ plan: 'comped' }).where(eq(users.id, user.id))
  const [grant] = await db
    .select({ id: tokenLedger.id })
    .from(tokenLedger)
    .where(and(eq(tokenLedger.userId, user.id), eq(tokenLedger.type, 'monthly_grant')))
    .limit(1)
  if (grant) return

  await db
    .insert(tokenLedger)
    .values({
      id: compLedgerId(user.id),
      userId: user.id,
      type: 'monthly_grant',
      amount: COMP_GRANT_TOKENS,
    })
    .onConflictDoNothing({ target: tokenLedger.id })
}
