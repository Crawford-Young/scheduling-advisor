// The Google half of deleting an account, in two steps around the deletion:
// the tokens are read while the person's rows are there, and Google is asked
// once they are gone. Plain server module: the caller passes the userId it got
// from auth().
import 'server-only'

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { hasAnyCalendarScope } from '@/lib/google-calendar-scopes'
import { readGoogleToken, revokeGoogleGrant } from '@/server/google-revoke'

/** The person waits for this; the page's server actions may run for 60 s. */
export const GOOGLE_REVOKE_TIMEOUT_MS = 10_000

const STILL_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."

interface Grant {
  /** Null for a stored token that cannot be decrypted: nothing can revoke it from here. */
  readonly token: string | null
  readonly hasCalendar: boolean
}

async function isRevoked(userId: string, { token }: Grant): Promise<boolean> {
  if (token === null) return false
  // The account is gone by now: nothing that happens here may fail the deletion.
  return revokeGoogleGrant(userId, token, { timeoutMs: GOOGLE_REVOKE_TIMEOUT_MS }).catch(
    () => false,
  )
}

/**
 * Reads and decrypts what the person allowed at Google, and returns the call
 * that revokes it. Call that once the account is deleted: it never throws, and
 * answers with what the person should still know, if anything. A Google account
 * belongs to one person (the accounts key is the provider and its account id),
 * so nobody else loses anything. A plain sign-in stores a token too: it is
 * revoked, and a failure there is only logged.
 */
export async function prepareGoogleRevoke(
  userId: string,
): Promise<() => Promise<string | undefined>> {
  const held = await db.query.accounts.findMany({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, 'google')),
    columns: { refresh_token: true, access_token: true, scope: true },
  })
  const grants = held.flatMap(({ refresh_token, access_token, scope }): Grant[] => {
    // Either token ends the whole grant; an access token lives for an hour.
    const stored = refresh_token ?? access_token
    if (stored === null) return []
    return [{ token: readGoogleToken(userId, stored), hasCalendar: hasAnyCalendarScope(scope) }]
  })
  return async () => {
    const revoked = await Promise.all(grants.map((grant) => isRevoked(userId, grant)))
    return grants.some((grant, index) => grant.hasCalendar && !revoked[index])
      ? STILL_AT_GOOGLE
      : undefined
  }
}
