import {
  cimdFetchRatelimit,
  mcpClientRatelimit,
  oauthRegisterRatelimit,
  oauthRevokeRatelimit,
  oauthTokenRatelimit,
} from '@/lib/redis'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'

// The authorization server's rate-limit seams (design §9,
// docs/agents/mcp-oauth.md). A plain server-only module. Each seam names its
// key and its posture on a limiter outage in ONE place: minting, registering
// and outbound fetches fail CLOSED; revoking and the per-client MCP limit fail
// OPEN (ruling).

/** Token endpoint: the caller's IP, then the client it names. Fails closed. */
export async function tokenMintLimit(
  ip: string,
  clientId: string | null,
): Promise<RateLimitOutcome> {
  const options = { failClosed: true, limiter: oauthTokenRatelimit }
  const byIp = await checkRateLimit(`oauth-tok:ip:${ip}`, options)
  if (byIp !== 'ok' || clientId === null) return byIp
  return checkRateLimit(`oauth-tok:c:${clientId}`, options)
}

/** Dynamic client registration, per IP. Fails closed. */
export function registerLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`dcr:ip:${ip}`, { failClosed: true, limiter: oauthRegisterRatelimit })
}

/** A client metadata document fetch, per host. Fails closed: it makes outbound requests. */
export function cimdFetchLimit(host: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`cimd:host:${host}`, { failClosed: true, limiter: cimdFetchRatelimit })
}

/** RFC 7009 revocation, per IP. Fails open: revoking must still work. */
export function revokeLimit(ip: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`oauth-rv:ip:${ip}`, { limiter: oauthRevokeRatelimit })
}

/** `/api/mcp`, every user of one client together. Fails open (ruling). */
export function mcpClientLimit(clientId: string): Promise<RateLimitOutcome> {
  return checkRateLimit(`mcp:c:${clientId}`, { limiter: mcpClientRatelimit })
}
