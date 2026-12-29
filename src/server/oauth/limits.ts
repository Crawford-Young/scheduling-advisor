import {
  apiBearerRatelimit,
  apiIpRatelimit,
  apiReadRatelimit,
  apiWriteRatelimit,
  blockerReadRatelimit,
  cimdFetchRatelimit,
  mcpBearerRatelimit,
  mcpIpRatelimit,
  mcpReadRatelimit,
  mcpTokenRatelimit,
  mcpWriteRatelimit,
  oauthRefreshRatelimit,
  oauthRegisterRatelimit,
  oauthRevokeRatelimit,
  oauthTokenRatelimit,
} from '@/lib/redis'
import { checkRateLimit, peekRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { hashSecret } from '@/server/oauth/crypto'

// The authorization server's rate-limit seams (design §9,
// docs/agents/mcp-oauth.md). A plain server-only module. Each seam names its
// key and its posture on a limiter outage in ONE place: minting (code
// exchange and refresh), registering and outbound fetches fail CLOSED, and so
// do MCP and `/api/v1` writes; revoking, MCP reads, the extension's reads,
// `/api/v1` reads and the per-IP, per-bearer and per-token limits fail OPEN
// (rulings). The extension's endpoint shares MCP's per-IP and per-bearer ones.

/**
 * Token endpoint, code exchange (and any grant but an exact `refresh_token`),
 * per caller IP. Fails closed. Never keyed on the body's `client_id`: it is
 * unauthenticated, so a bucket on it would let anyone lock every user of a
 * shared client out of code exchange.
 */
export function tokenMintLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-tok:ip:${ip}`, { failClosed: true, limiter: oauthTokenRatelimit })
}

/**
 * Token endpoint, refresh, per caller IP, on its own larger allowance: a
 * hosted client refreshes all its users from one egress IP, and those
 * refreshes never spend the code-exchange bucket. Fails closed: it mints.
 * Never keyed on the body's `client_id`, for the reason above.
 */
export function tokenRefreshLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-rt:ip:${ip}`, { failClosed: true, limiter: oauthRefreshRatelimit })
}

/** Dynamic client registration, per IP. Fails closed. */
export function registerLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`dcr:ip:${ip}`, { failClosed: true, limiter: oauthRegisterRatelimit })
}

/**
 * A client metadata document fetch: the caller's IP, then the full client id
 * (never its host, which random paths would drain for the real client). Fails
 * closed: it makes outbound requests.
 */
export async function cimdFetchLimit(ip: string, clientId: string): Promise<RateLimitOutcome> {
  const options = { failClosed: true, limiter: cimdFetchRatelimit }
  const byIp = await checkRateLimit(`cimd:ip:${ip}`, options)
  if (byIp !== 'ok') return byIp
  return checkRateLimit(`cimd:id:${clientId}`, options)
}

/** RFC 7009 revocation, per IP. Fails open: revoking must still work. */
export function revokeLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-rv:ip:${ip}`, { limiter: oauthRevokeRatelimit })
}

/**
 * `/api/mcp`, one caller IP, read before its bearer is looked up and spent
 * only by a bearer that fails (`mcpIpSpend`): random bearers cannot buy
 * unbounded database reads, and no valid token, refused or not, spends it,
 * so one busy user of a shared egress IP cannot lock out the others. Fails open.
 */
export function mcpIpPeek(ip: string): Promise<RateLimitOutcome> {
  return peekRateLimit(mcpIpKey(ip), { limiter: mcpIpRatelimit })
}

/** Spends one unit of the `mcpIpPeek` bucket: a failed bearer check. Fails open. */
export function mcpIpSpend(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(mcpIpKey(ip), { limiter: mcpIpRatelimit })
}

function mcpIpKey(ip: string): string {
  return `mcp:ip:${ip}`
}

/**
 * `/api/mcp`, one bearer, read before it is looked up and spent only by a
 * valid token its own limits refuse (`mcpBearerSpend`): a refused token
 * cannot buy unbounded database reads, and it drains only its own bucket,
 * never one its IP shares. Keyed by the token's SHA-256 (`hashSecret`), never
 * the token. Fails open.
 */
export function mcpBearerPeek(token: string): Promise<RateLimitOutcome> {
  return peekRateLimit(mcpBearerKey(token), { limiter: mcpBearerRatelimit })
}

/** Spends one unit of the `mcpBearerPeek` bucket: a valid token over its limits. Fails open. */
export function mcpBearerSpend(token: string): Promise<RateLimitOutcome> {
  return checkRateLimit(mcpBearerKey(token), { limiter: mcpBearerRatelimit })
}

/**
 * Domain-separated from the stored token hash, so a limiter key that reaches a
 * log or Upstash analytics is never the value `findAccessToken` looks up.
 */
function mcpBearerKey(token: string): string {
  return `mcp:th:${hashSecret(`mcp-bucket:${token}`)}`
}

/** `/api/mcp`, every request of one user. Fails open (ruling: MCP reads fail open). */
export function mcpReadLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp:u:${userId}`, { limiter: mcpReadRatelimit })
}

/** `/api/mcp`, every request made with one access token (by its row id). Fails open. */
export function mcpTokenLimit(tokenId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp:t:${tokenId}`, { limiter: mcpTokenRatelimit })
}

/** `/api/mcp`, each write tool call of one user. Fails CLOSED (ruling): the cost bound. */
export function mcpWriteLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp-w:u:${userId}`, { failClosed: true, limiter: mcpWriteRatelimit })
}

// `/api/v1`, the phone app's API (docs/agents/api-v1.md). The two pre-lookup
// buckets work exactly like `/api/mcp`'s, in keys of their own, so neither
// endpoint can drain the other's. All fail OPEN but the write one, as for MCP:
// a refused check-in is a 429, and the app sends it again.

/** `/api/v1`, one caller IP: peeked before the token lookup, spent by a failed bearer. */
export function apiIpPeek(ip: string): Promise<RateLimitOutcome> {
  return peekRateLimit(apiIpKey(ip), { limiter: apiIpRatelimit })
}

export function apiIpSpend(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(apiIpKey(ip), { limiter: apiIpRatelimit })
}

function apiIpKey(ip: string): string {
  return `api:ip:${ip}`
}

/** `/api/v1`, one bearer: peeked before its lookup, spent by a valid token over its limits. */
export function apiBearerPeek(token: string): Promise<RateLimitOutcome> {
  return peekRateLimit(apiBearerKey(token), { limiter: apiBearerRatelimit })
}

export function apiBearerSpend(token: string): Promise<RateLimitOutcome> {
  return checkRateLimit(apiBearerKey(token), { limiter: apiBearerRatelimit })
}

/** Never the stored token hash, for the reason at `mcpBearerKey`. */
function apiBearerKey(token: string): string {
  return `api:th:${hashSecret(`api-bucket:${token}`)}`
}

/** `/api/v1`, every request of one user. */
export function apiReadLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`api:u:${userId}`, { limiter: apiReadRatelimit })
}

/** `/api/v1`, every write of one user, on top of `apiReadLimit`. Fails CLOSED. */
export function apiWriteLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`api-w:u:${userId}`, { failClosed: true, limiter: apiWriteRatelimit })
}

/** `/api/site-blocking`, every read of one user. Fails open, as MCP reads do. */
export function blockerReadLimit(userId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`blocker:u:${userId}`, { limiter: blockerReadRatelimit })
}
