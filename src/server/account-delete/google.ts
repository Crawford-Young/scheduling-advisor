// The Google half of deleting an account, in two steps around the deletion:
// the grants are read while the person's rows are there, and Google is asked
// once they are gone. Plain server module: the caller passes the userId it got
// from auth().
import 'server-only'

import { endStoredGrant } from '@/server/connections/google-revoke'
import { readGoogleGrants } from '@/server/connections/store'

const STILL_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."

/**
 * Reads what the person allowed at Google, and returns the call that ends it.
 * Call that once the account is deleted: it never throws, and answers with what
 * the person should still know, if anything. Their own rows are gone by then, so
 * a Google account still in use is someone else's, and is left alone. A plain
 * sign-in stores a token too: its grant is ended, and a failure there is only
 * logged.
 */
export async function prepareGoogleRevoke(
  userId: string,
): Promise<() => Promise<string | undefined>> {
  const grants = await readGoogleGrants(userId)
  return async () => {
    const ends = await Promise.all(grants.map((grant) => endStoredGrant(userId, grant)))
    return grants.some(({ hasCalendar }, index) => hasCalendar && ends[index] === 'left')
      ? STILL_AT_GOOGLE
      : undefined
  }
}
