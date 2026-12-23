import { logger } from '@/lib/logger'
import { decryptToken } from '@/lib/token-crypto'
import { googleRevokeUrl } from '@/server/services/impl/google-api-root'
import { lockGoogleAccount } from './google-account-lock'
import {
  isGoogleAccountHeld,
  isGoogleCalendarInUse,
  markGoogleAccountEnded,
  type RevocableGrant,
} from './store'

// Ending a grant at Google (cybond-specs#63). A PLAIN server-only module, never
// 'use server': it takes tokens. Google's revoke ends the app's whole grant for
// that Google account, for everyone who uses it, so one is sent only under the
// account's lock and once nobody is found to use it.

const REVOKE_TIMEOUT_MS = 10_000
const BAD_REQUEST = 400
/** Google's reason when the grant is gone already: the person removed Cybond there, or it ran out. */
const GRANT_GONE = 'invalid_token'

/**
 * `ended` by this call, `gone` before it, `refused`, or `unclear`: Google gave no
 * answer, or failed, and may still end the grant after this.
 */
type RevokeAnswer = 'ended' | 'gone' | 'refused' | 'unclear'

async function isGoneAlready(response: Response): Promise<boolean> {
  const body: unknown = await response.json().catch(() => null)
  return typeof body === 'object' && body !== null && 'error' in body && body.error === GRANT_GONE
}

async function revoke(userId: string, token: string): Promise<RevokeAnswer> {
  try {
    // Token travels in the POST body — request URLs are not secret-safe.
    const response = await fetch(googleRevokeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    })
    if (response.ok) return 'ended'
    if (response.status === BAD_REQUEST && (await isGoneAlready(response))) return 'gone'
    logger.error({ status: response.status, userId }, 'Google refused a token revoke')
    return response.status === BAD_REQUEST ? 'refused' : 'unclear'
  } catch (err) {
    logger.error({ err, userId }, 'Google token revoke failed')
    return 'unclear'
  }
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
 * Ends one grant, its token in the clear, unless `isInUse` finds someone who would
 * lose theirs with it. True once it is gone. When the lock cannot be taken nothing
 * is sent: a grant left at Google can be removed there, a lost one cannot be undone.
 */
async function endGrant(
  userId: string,
  { providerAccountId, token }: RevocableGrant,
  isInUse: (providerAccountId: string) => Promise<boolean>,
): Promise<boolean> {
  const lock = await lockGoogleAccount(providerAccountId)
  if (lock.status !== 'held') {
    logger.warn({ userId, lock: lock.status }, 'A Google grant was not revoked: no lock')
    return false
  }
  let answer: RevokeAnswer | null = null
  try {
    if (await isInUse(providerAccountId)) return false
    answer = await revoke(userId, token)
    if (answer === 'ended' || answer === 'unclear') await markEnded(userId, providerAccountId)
    return answer === 'ended' || answer === 'gone'
  } catch (err) {
    logger.error({ err, userId }, 'Google account use is unknown: a grant was not revoked')
    return false
  } finally {
    // An unclear one may still take effect: the lock keeps new grants out until it lapses.
    if (answer !== 'unclear') await lock.release()
  }
}

/**
 * Ends the grant of a connection Cybond has forgotten, its token as stored, unless
 * someone else has that Google account's calendar connected. Never throws: false
 * when Google may still list Cybond.
 */
export async function endStoredGrant(userId: string, grant: RevocableGrant): Promise<boolean> {
  let token: string
  try {
    token = decryptToken(grant.token)
  } catch (err) {
    logger.error({ err, userId }, 'A forgotten Google token cannot be read: it was not revoked')
    return false
  }
  return endGrant(userId, { ...grant, token }, isGoogleCalendarInUse)
}

/**
 * Hands back a grant Cybond refused, its token in the clear, unless anyone uses
 * that Google account here: they would lose theirs with it. Best effort, and
 * never throws.
 */
export async function returnGrant(userId: string, grant: RevocableGrant): Promise<void> {
  await endGrant(userId, grant, isGoogleAccountHeld)
}
