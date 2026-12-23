import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { authSessions, passkeys, users } from '@/db/schema'
import { env } from '@/env'
import { reportError } from '@/lib/report-error'
import { grantCompIfListed, parseCompedEmails } from '@/server/comped-accounts'
import { assignDefaultUsername } from '@/server/default-username'
import { grantSignupPromotions, healPromotionGrants } from '@/server/promotions'

// What Cybond itself does around a sign-in, called by the engine (engine.ts)
// with ids and emails it has just checked, never with anything the browser
// sent. A plain module: these take a user id, so they must never become
// client-reachable.

const compedEmails = parseCompedEmails(env.COMPED_EMAILS)

/** One is an account, two are already too many to choose from. */
const ONE_TOO_MANY = 2

export interface AddressHolder {
  readonly id: string
  /** Somebody vouched that the address is theirs. */
  readonly verified: boolean
}

/** The accounts that use this address, in any letter case; never more than two are named. */
export async function holdersOf(email: string): Promise<readonly AddressHolder[]> {
  return db
    .select({ id: users.id, verified: users.emailIsVerified })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email.toLowerCase()))
    .limit(ONE_TOO_MANY)
}

/** Whether an account already uses this address, in any letter case. */
export async function emailIsTaken(email: string): Promise<boolean> {
  return (await holdersOf(email)).length > 0
}

/**
 * Records that the provider vouched for the address the account holds. The
 * engine does the same, but only for a stored address in lower case, and an
 * older account can hold it as Google wrote it. A provider address that is no
 * longer the stored one proves nothing about the stored one.
 */
export async function markEmailVerified(userId: string, email: string): Promise<void> {
  await db
    .update(users)
    .set({ emailIsVerified: true })
    .where(
      and(
        eq(users.id, userId),
        eq(users.emailIsVerified, false),
        eq(sql`lower(${users.email})`, email.toLowerCase()),
      ),
    )
}

export async function passkeyIsHeld(passkeyId: string): Promise<boolean> {
  const held = await db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.id, passkeyId))
  return held.length > 0
}

/**
 * Ends the session this browser held before the one it was just given, whoever
 * that belonged to: its cookie is replaced, so nobody could end it from here.
 * Never throws: a failure here must not refuse the sign-in.
 */
export async function endReplacedSession(token: string): Promise<void> {
  try {
    await db.delete(authSessions).where(eq(authSessions.token, token))
  } catch (error) {
    reportError(error)
  }
}

/**
 * A new account: a generated username, then any signup deal. Neither step
 * throws: both report their own failure, and the next sign-in or the settings
 * page puts it right.
 */
export async function welcomeNewUser(userId: string, name: string | null): Promise<void> {
  await assignDefaultUsername(userId, name)
  await grantSignupPromotions(userId)
}

/**
 * Every sign-in, a new account's first one included: the comp for a listed
 * address the provider has vouched for, then any deal credit still owed.
 * Never throws: a failure here must not refuse the sign-in.
 */
export async function afterSignIn(userId: string): Promise<void> {
  try {
    const [user] = await db
      .select({ email: users.email, verified: users.emailIsVerified })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (user?.verified) await grantCompIfListed(user.email, compedEmails)
  } catch (error) {
    reportError(error)
  }
  await healPromotionGrants(userId)
}
