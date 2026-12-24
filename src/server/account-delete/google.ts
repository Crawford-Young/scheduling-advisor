// The Google half of deleting an account, in two steps around the deletion:
// the grants are read while the person's rows are there, and Google is asked
// once they are gone. Plain server module: the caller passes the userId it got
// from auth().
import 'server-only'

import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { endStoredGrant, type GrantEnd } from '@/server/connections/google-revoke'
import { readGoogleGrants, type RevocableGrant } from '@/server/connections/store'

const STILL_AT_GOOGLE =
  "Google may still list Cybond. To remove it, open your Google Account's third-party access."

/** The account is gone by now, so nothing may be thrown. */
async function end(userId: string, grant: RevocableGrant): Promise<GrantEnd> {
  try {
    return await endStoredGrant(userId, grant)
  } catch (error) {
    // By name only: an error could carry the token.
    logger.error({ userId, errorName: errorName(error) }, 'A Google grant was not ended')
    return 'left'
  }
}

/**
 * Reads what the person allowed at Google, and returns the call that ends it.
 * Call that once the account is deleted: it never throws, and answers with what
 * the person should still know, if anything. Their own rows are gone by then, so
 * a Google account still in use is someone else's, and is left alone. A plain
 * sign-in is a grant too: Google lists Cybond for it until it is ended.
 */
export async function prepareGoogleRevoke(
  userId: string,
): Promise<() => Promise<string | undefined>> {
  const grants = await readGoogleGrants(userId)
  return async () => {
    const ends = await Promise.all(grants.map((grant) => end(userId, grant)))
    return ends.includes('left') ? STILL_AT_GOOGLE : undefined
  }
}
