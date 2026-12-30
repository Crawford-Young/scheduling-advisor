import type { RateLimitOutcome } from '@/lib/rate-limit-guard'
import { fetchClientMetadata, isCimdClientId } from './cimd'
import { firstPartyClient } from './first-party-clients'
import { cimdFetchLimit } from './limits'
import { findClient, upsertCimdClient, type CimdClientInput, type OAuthClient } from './store'

// The one way to turn a `client_id` into a client (design §2.2,
// docs/agents/mcp-oauth.md). A plain server-only module. Cybond's own
// clients are answered from code (first-party-clients.ts). A DCR client is a
// stored row. A CIMD client is a stored row while its metadata is fresh;
// otherwise its document is fetched again behind the per-IP and per-client-id
// limiter (fails closed) and the SSRF guard (cimd.ts), and upserted. When the
// limiter refuses the refetch, a stored stale row is answered rather than
// nothing, so nobody can drain a real client's bucket to lock it out; a fetch
// that fails for any other reason leaves the client unknown.

export interface ResolveClientDeps {
  readonly findClient: (id: string) => Promise<OAuthClient | null>
  readonly upsertCimdClient: (input: CimdClientInput) => Promise<OAuthClient>
  readonly fetchClientMetadata: (clientId: string) => Promise<CimdClientInput | null>
  readonly cimdFetchLimit: (ip: string, clientId: string) => Promise<RateLimitOutcome>
  readonly now: () => Date
}

export const DEFAULT_RESOLVE_CLIENT_DEPS: ResolveClientDeps = Object.freeze({
  findClient,
  upsertCimdClient,
  fetchClientMetadata,
  cimdFetchLimit,
  now: () => new Date(),
})

function isUsable(client: OAuthClient, now: Date): boolean {
  if (client.kind === 'dcr') return true
  return client.metadataExpiresAt !== null && client.metadataExpiresAt > now
}

/**
 * The client `clientId` names, or null when it is unknown, its metadata cannot
 * be fetched, or the fetch is limited with no stored row. `ip` is the caller's,
 * for the fetch limit. A store failure throws to the caller.
 */
export async function resolveClient(
  clientId: string,
  ip: string,
  deps: ResolveClientDeps = DEFAULT_RESOLVE_CLIENT_DEPS,
): Promise<OAuthClient | null> {
  const builtIn = firstPartyClient(clientId)
  if (builtIn !== null) return builtIn
  const stored = await deps.findClient(clientId)
  if (stored !== null && isUsable(stored, deps.now())) return stored
  if (!isCimdClientId(clientId)) return null
  if ((await deps.cimdFetchLimit(ip, clientId)) !== 'ok') return stored
  const metadata = await deps.fetchClientMetadata(clientId)
  if (metadata === null) return null
  return deps.upsertCimdClient(metadata)
}
