import {
  cimdFetchRatelimit,
  mcpClientRatelimit,
  mcpIpRatelimit,
  mcpReadRatelimit,
  mcpTokenRatelimit,
  mcpWriteRatelimit,
  oauthRegisterRatelimit,
  oauthRevokeRatelimit,
  oauthTokenRatelimit,
} from '@/lib/redis'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'

// The authorization server's rate-limit seams (design §9,
// docs/agents/mcp-oauth.md). A plain server-only module. Each seam names its
// key and its posture on a limiter outage in ONE place: minting, registering
// and outbound fetches fail CLOSED, and so do MCP writes; revoking, MCP reads
// and the per-IP, per-client and per-token MCP limits fail OPEN (rulings).

/**
 * Token endpoint, per caller IP. Fails closed. Never keyed on the body's
 * `client_id`: it is unauthenticated, so a bucket on it would let anyone lock
 * every user of a shared client out of code exchange and refresh.
 */
export function tokenMintLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-tok:ip:${ip}`, { failClosed: true, limiter: oauthTokenRatelimit })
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
 * `/api/mcp`, each bearer request from one caller IP, before its token is
 * looked up: random bearers cannot buy unbounded database reads. Fails open.
 */
export function mcpIpLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp:ip:${ip}`, { limiter: mcpIpRatelimit })
}

/** `/api/mcp`, every user of one client together. Fails open (ruling). */
export function mcpClientLimit(clientId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp:c:${clientId}`, { limiter: mcpClientRatelimit })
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
