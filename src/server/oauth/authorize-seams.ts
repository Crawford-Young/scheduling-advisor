import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { findClient, type OAuthClient } from './store'

// The two seams GET /oauth/authorize and the consent action call through
// (cybond-specs#37). A PLAIN server-only module. Each is one function with a
// fixed signature, so the CIMD fetch and the dedicated limiter (design note
// §2.2, §9) replace its body without touching a caller.

/**
 * The client an authorize request names. Today: a client already in
 * `oauth_clients` (DCR, or CIMD fetched before). The CIMD-aware lookup (fetch
 * an `https://` id under the SSRF guard, upsert, answer it) replaces this body.
 */
export async function resolveAuthorizeClient(clientId: string): Promise<OAuthClient | null> {
  return findClient(clientId)
}

/**
 * The `oauth-az:u:` limiter (§9): per user, fail CLOSED. Today on the shared
 * window under its own key; the dedicated `@/lib/redis` limiter goes in as
 * `limiter:` here.
 */
export async function limitAuthorize(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-az:u:${userId}`, { failClosed: true })
}
