import { oauthAuthorizePageRatelimit, oauthAuthorizeRatelimit } from '@/lib/redis'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { resolveClient } from './clients'
import type { OAuthClient } from './store'

// The two seams GET /oauth/authorize and the consent action call through
// (cybond-specs#37). A PLAIN server-only module, so callers and their tests
// mock one fixed signature each.

/**
 * The client an authorize request names: a DCR client, a fresh CIMD client,
 * or a CIMD client fetched now under the SSRF guard and its per-IP and
 * per-client-id limit, keyed on the caller's `ip` (design note §2.2). Null for
 * anything else.
 */
export async function resolveAuthorizeClient(
  clientId: string,
  ip: string,
): Promise<OAuthClient | null> {
  return resolveClient(clientId, ip)
}

/**
 * The `oauth-az:u:` limiter (§9): 20 per 10 minutes per user, fails CLOSED.
 * Spent only by the consent decision (a same-origin POST), never by the GET,
 * which a cross-site page can trigger for a signed-in person at will.
 */
export async function limitAuthorize(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-az:u:${userId}`, {
    failClosed: true,
    limiter: oauthAuthorizeRatelimit,
  })
}

/** GET /oauth/authorize, `oauth-az:ip:` per caller IP: 60 per 10 minutes, fails CLOSED. */
export async function limitAuthorizePage(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-az:ip:${ip}`, {
    failClosed: true,
    limiter: oauthAuthorizePageRatelimit,
  })
}
