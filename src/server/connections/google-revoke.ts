import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { decryptToken } from '@/lib/token-crypto'
import { googleRevokeUrl } from '@/server/services/impl/google-api-root'
import { GOOGLE_ACCOUNT_LOCK_TTL_MS, lockGoogleAccount } from './google-account-lock'
import {
  isGoogleAccountHeld,
  isGoogleCalendarInUse,
  markGoogleAccountEnded,
  type GrantToken,
  type RevocableGrant,
} from './store'

// Ending a grant at Google (cybond-specs#63). A PLAIN server-only module, never
// 'use server': it takes tokens. Google's revoke ends the app's whole grant for
// that Google account, for everyone who uses it, so one is sent only under the
// account's lock and once nobody is found to use it.

const REVOKE_TIMEOUT_MS = 10_000
/** How long Google is given to finish a revoke that timed out here. */
const REVOKE_SETTLE_MS = 30_000
/** Once the account's lock is older than this, it could lapse before a revoke is over. */
const REVOKE_LATEST_MS = GOOGLE_ACCOUNT_LOCK_TTL_MS - REVOKE_TIMEOUT_MS - REVOKE_SETTLE_MS
const BAD_REQUEST = 400
/** Google's reason when the grant is gone already: the person removed Cybond there, or it ran out. */
const GRANT_GONE = 'invalid_token'

/**
 * `ended` by this call, `gone` before it, `refused`, or `unclear`: Google gave no
 * answer, or failed, and may still end the grant after this.
 */
type RevokeAnswer = 'ended' | 'gone' | 'refused' | 'unclear'

/**
 * What became of a grant Cybond no longer wants.
 * - `ended`: Google no longer has it.
 * - `in-use`: that Google account is still used here, by a connection or, for a grant
 *   handed back, by any sign-in too. The person is told nothing: removing it at Google
 *   could stop that use, which may be someone else's.
 * - `left`: Google may still have it, so the person is told how to remove it there.
 */
export type GrantEnd = 'ended' | 'in-use' | 'left'

async function isGoneAlready(response: Response): Promise<boolean> {
  const body: unknown = await response.json().catch(() => null)
  return typeof body === 'object' && body !== null && 'error' in body && body.error === GRANT_GONE
}

type RevokeFailure = { readonly status: number } | { readonly errorName: string }

/** By status or class name only: what was thrown could carry the token. */
function logFailed(userId: string, failure: RevokeFailure): void {
  logger.error({ event: 'google_revoke_failed', userId, ...failure }, 'Google token not revoked')
}

async function revoke(userId: string, token: string, signal: AbortSignal): Promise<RevokeAnswer> {
  try {
    // Token travels in the POST body — request URLs are not secret-safe.
    const response = await fetch(googleRevokeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal,
    })
    if (response.ok) return 'ended'
    if (response.status === BAD_REQUEST && (await isGoneAlready(response))) return 'gone'
    logFailed(userId, { status: response.status })
    return response.status === BAD_REQUEST ? 'refused' : 'unclear'
  } catch (err) {
    logFailed(userId, { errorName: errorName(err) })
    return 'unclear'
  }
}

/** A grant's token in the clear, or null for a stored one that cannot be read. */
interface ClearToken extends Pick<GrantToken, 'isAccessToken'> {
  readonly token: string | null
}

/**
 * Tries a grant's tokens until Google takes one, or gives no clear answer. `gone` only
 * when it knows none of them and a refresh token is among them: an access token that ran
 * out says nothing of the grant behind it, and nor does one that cannot be read.
 */
async function revokeAny(userId: string, tokens: readonly ClearToken[]): Promise<RevokeAnswer> {
  // One limit for them all: the account's lock, and a person, are waiting.
  const signal = AbortSignal.timeout(REVOKE_TIMEOUT_MS)
  let isGone = tokens.some(({ isAccessToken }) => !isAccessToken)
  for (const { token } of tokens) {
    const answer = token === null ? 'refused' : await revoke(userId, token, signal)
    if (answer === 'ended' || answer === 'unclear') return answer
    if (answer === 'refused') isGone = false
  }
  return isGone ? 'gone' : 'refused'
}

/** Whoever connected this Google account without its lock is asked to reconnect. */
async function markEnded(userId: string, providerAccountId: string): Promise<void> {
  try {
    await markGoogleAccountEnded(providerAccountId)
  } catch (err) {
    logger.error({ err, userId }, 'Connections to a revoked Google account were not marked')
  }
}

/**
 * Ends one grant, its tokens in the clear, unless `isInUse` finds someone who would
 * lose theirs with it. Nothing is sent without the lock, or late in its life: a
 * grant left at Google can be removed there, a lost one cannot be undone.
 */
async function endGrant(
  userId: string,
  providerAccountId: string,
  tokens: readonly ClearToken[],
  isInUse: (providerAccountId: string) => Promise<boolean>,
): Promise<GrantEnd> {
  // Before the lock is asked for, so it is never younger than this says.
  const lockedAt = Date.now()
  const lock = await lockGoogleAccount(providerAccountId)
  let answer: RevokeAnswer | null = null
  try {
    // Asked without the lock too: whoever uses it is not to lose it by hand either.
    if (await isInUse(providerAccountId)) return 'in-use'
    if (lock.status !== 'held' || Date.now() - lockedAt > REVOKE_LATEST_MS) {
      logger.warn({ userId, lock: lock.status }, 'A Google grant was not revoked: no lock')
      return 'left'
    }
    answer = await revokeAny(userId, tokens)
    if (answer === 'ended' || answer === 'unclear') await markEnded(userId, providerAccountId)
    return answer === 'ended' || answer === 'gone' ? 'ended' : 'left'
  } catch (err) {
    logger.error({ err, userId }, 'Google account use is unknown: a grant was not revoked')
    return 'left'
  } finally {
    // An unclear one may still take effect: the lock keeps new grants out until it lapses.
    if (lock.status === 'held' && answer !== 'unclear') await lock.release()
  }
}

function readToken(userId: string, stored: string): string | null {
  try {
    return decryptToken(stored)
  } catch (err) {
    logFailed(userId, { errorName: errorName(err) })
    return null
  }
}

/**
 * Ends a grant whose rows Cybond has dropped or deleted, its tokens as stored, unless
 * someone else has that Google account's calendar connected. Never throws.
 */
export async function endStoredGrant(userId: string, grant: RevocableGrant): Promise<GrantEnd> {
  const tokens = grant.tokens.map((held) => ({ ...held, token: readToken(userId, held.token) }))
  return endGrant(userId, grant.providerAccountId, tokens, isGoogleCalendarInUse)
}

/**
 * Hands back a grant Cybond refused, its tokens in the clear, unless anyone uses
 * that Google account here: they would lose theirs with it. Best effort, and
 * never throws.
 */
export async function returnGrant(userId: string, grant: RevocableGrant): Promise<GrantEnd> {
  return endGrant(userId, grant.providerAccountId, grant.tokens, isGoogleAccountHeld)
}
