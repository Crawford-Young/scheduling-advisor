// The one request that ends a Google grant (disconnecting the calendar,
// deleting an account). Plain server-only module, never 'use server': the caller
// passes a token from the signed-in person's own row.
import 'server-only'

import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { decryptToken } from '@/lib/token-crypto'
import { googleRevokeUrl } from '@/server/services/impl/google-api-root'

const BAD_REQUEST = 400

/** Google's answer for a token that is already revoked or has expired. */
function isDeadToken(body: string): boolean {
  try {
    return (JSON.parse(body) as { error?: unknown } | null)?.error === 'invalid_token'
  } catch {
    return false
  }
}

function logFailed(
  userId: string,
  failure: { readonly status: number } | { readonly errorName: string },
): void {
  logger.error({ event: 'google_revoke_failed', userId, ...failure }, 'Google token not revoked')
}

/** The token as Google knows it, or null (logged) when the stored one cannot be decrypted. */
export function readGoogleToken(userId: string, storedToken: string): string | null {
  try {
    return decryptToken(storedToken)
  } catch (error) {
    logFailed(userId, { errorName: errorName(error) })
    return null
  }
}

/**
 * Asks Google to end the grant behind a token. True when Google confirms it or
 * no longer knows the token, so a second run is no failure. Anything else is
 * false and logged by status or class name only. Never throws. `timeoutMs` is
 * for a caller that must answer in time.
 */
export async function revokeGoogleGrant(
  userId: string,
  token: string,
  { timeoutMs }: { readonly timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    const response = await fetch(googleRevokeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      // Token travels in the POST body — request URLs are not secret-safe.
      body: new URLSearchParams({ token }),
      ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
    })
    if (response.ok) return true
    const { status } = response
    if (status === BAD_REQUEST && isDeadToken(await response.text())) return true
    logFailed(userId, { status })
  } catch (error) {
    logFailed(userId, { errorName: errorName(error) })
  }
  return false
}
