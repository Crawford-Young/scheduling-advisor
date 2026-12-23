import { logger } from '@/lib/logger'
import { decryptToken } from '@/lib/token-crypto'
import { googleRevokeUrl } from '@/server/services/impl/google-api-root'
import { isGoogleAccountHeld } from './store'

// Ending a grant at Google (cybond-specs#63). A PLAIN server-only module, never
// 'use server': it takes tokens. Google's revoke ends the app's whole grant for
// that Google account, for everyone who uses it, so callers check that first.

const REVOKE_TIMEOUT_MS = 10_000

/** Revokes one token, as stored or in the clear. Never throws: false when Google may still hold the grant. */
export async function revokeAtGoogle(userId: string, token: string): Promise<boolean> {
  try {
    // Token travels in the POST body — request URLs are not secret-safe.
    const response = await fetch(googleRevokeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: decryptToken(token) }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    })
    if (!response.ok) {
      logger.error({ status: response.status, userId }, 'Google refused a token revoke')
    }
    return response.ok
  } catch (err) {
    logger.error({ err, userId }, 'Google token revoke failed')
    return false
  }
}

/** A grant Google gave that Cybond did not store. */
export interface RefusedGrant {
  readonly providerAccountId: string
  /** In the clear. */
  readonly token: string
}

/**
 * Hands back a grant Cybond refused, unless anyone uses that Google account
 * here: they would lose theirs with it. Best effort, and never throws.
 */
export async function returnGrant(
  userId: string,
  { providerAccountId, token }: RefusedGrant,
): Promise<void> {
  try {
    if (await isGoogleAccountHeld(providerAccountId)) return
  } catch (err) {
    logger.error({ err, userId }, 'Google account use is unknown: a refused grant was not revoked')
    return
  }
  await revokeAtGoogle(userId, token)
}
