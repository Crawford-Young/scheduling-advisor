import { beforeEach, describe, expect, it, vi } from 'vitest'

// The store and limiter modules reach the database and Redis at import time;
// every call in these tests goes through injected deps instead.
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => ({}))

import { resolveClient, type ResolveClientDeps } from './clients'
import { APP_CLIENT, APP_CLIENT_ID } from './app-client'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID } from './extension-client'
import type { CimdClientInput, OAuthClient } from './store'

const NOW = new Date('2026-12-09T12:00:00Z')
const HOUR_MS = 60 * 60 * 1000
const CIMD_ID = 'https://client.example.com/oauth/metadata.json'
const DCR_ID = 'dcr_abc123'
const IP = '203.0.113.9'

const dcrClient: OAuthClient = {
  id: DCR_ID,
  kind: 'dcr',
  clientName: 'Local tool',
  redirectUris: ['http://127.0.0.1:3333/callback'],
  clientUri: null,
  metadataExpiresAt: null,
}

function cimdClient(expiresAt: Date): OAuthClient {
  return {
    id: CIMD_ID,
    kind: 'cimd',
    clientName: 'Example',
    redirectUris: ['https://client.example.com/callback'],
    clientUri: null,
    metadataExpiresAt: expiresAt,
  }
}

const fetched: CimdClientInput = {
  id: CIMD_ID,
  clientName: 'Example (fresh)',
  redirectUris: ['https://client.example.com/callback'],
  clientUri: null,
  cacheSeconds: 600,
}

const upserted = cimdClient(new Date(NOW.getTime() + HOUR_MS))

function makeDeps(found: OAuthClient | null) {
  return {
    findClient: vi.fn<ResolveClientDeps['findClient']>().mockResolvedValue(found),
    upsertCimdClient: vi.fn<ResolveClientDeps['upsertCimdClient']>().mockResolvedValue(upserted),
    fetchClientMetadata: vi
      .fn<ResolveClientDeps['fetchClientMetadata']>()
      .mockResolvedValue(fetched),
    cimdFetchLimit: vi.fn<ResolveClientDeps['cimdFetchLimit']>().mockResolvedValue('ok'),
    now: () => NOW,
  }
}

describe('resolveClient', () => {
  let deps: ReturnType<typeof makeDeps>

  beforeEach(() => {
    deps = makeDeps(null)
  })

  it('returns a stored DCR client without any fetch', async () => {
    deps = makeDeps(dcrClient)
    await expect(resolveClient(DCR_ID, IP, deps)).resolves.toBe(dcrClient)
    expect(deps.findClient).toHaveBeenCalledWith(DCR_ID)
    expect(deps.cimdFetchLimit).not.toHaveBeenCalled()
    expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
  })

  it('returns a cached CIMD client whose metadata has not expired', async () => {
    const fresh = cimdClient(new Date(NOW.getTime() + 1))
    deps = makeDeps(fresh)
    await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBe(fresh)
    expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
  })

  it.each([
    ['expired', new Date(NOW.getTime() - HOUR_MS)],
    ['expiring this instant', NOW],
  ])('refetches a CIMD client whose metadata is %s', async (_label, expiresAt) => {
    deps = makeDeps(cimdClient(expiresAt))
    await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBe(upserted)
    expect(deps.cimdFetchLimit).toHaveBeenCalledWith(IP, CIMD_ID)
    expect(deps.fetchClientMetadata).toHaveBeenCalledWith(CIMD_ID)
    expect(deps.upsertCimdClient).toHaveBeenCalledWith(fetched)
  })

  it('refetches a CIMD row that carries no expiry at all', async () => {
    deps = makeDeps({ ...cimdClient(NOW), metadataExpiresAt: null })
    await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBe(upserted)
  })

  it('fetches and stores an unknown CIMD client', async () => {
    await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBe(upserted)
    expect(deps.upsertCimdClient).toHaveBeenCalledWith(fetched)
  })

  it.each(['limited', 'unavailable'] as const)(
    'fetches nothing when the per-IP or per-client-id limit answers %s',
    async (outcome) => {
      deps.cimdFetchLimit.mockResolvedValue(outcome)
      await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBeNull()
      expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
      expect(deps.upsertCimdClient).not.toHaveBeenCalled()
    },
  )

  it('never reuses a stale entry when the refetch is refused', async () => {
    deps = makeDeps(cimdClient(new Date(NOW.getTime() - HOUR_MS)))
    deps.fetchClientMetadata.mockResolvedValue(null)
    await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBeNull()
    expect(deps.upsertCimdClient).not.toHaveBeenCalled()
  })

  it.each(['limited', 'unavailable'] as const)(
    'serves the stored stale row when the limiter answers %s, fetching nothing',
    async (outcome) => {
      const stale = cimdClient(new Date(NOW.getTime() - HOUR_MS))
      deps = makeDeps(stale)
      deps.cimdFetchLimit.mockResolvedValue(outcome)
      await expect(resolveClient(CIMD_ID, IP, deps)).resolves.toBe(stale)
      expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
      expect(deps.upsertCimdClient).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['an unknown DCR id', DCR_ID],
    ['an http URL', 'http://client.example.com/metadata.json'],
    ['an IP literal', 'https://203.0.113.7/metadata.json'],
    ['an empty id', ''],
  ])('returns null for %s without a fetch', async (_label, id) => {
    await expect(resolveClient(id, IP, deps)).resolves.toBeNull()
    expect(deps.cimdFetchLimit).not.toHaveBeenCalled()
    expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
  })

  it('lets a store failure propagate rather than answering a client', async () => {
    deps.findClient.mockRejectedValue(new Error('db down'))
    await expect(resolveClient(CIMD_ID, IP, deps)).rejects.toThrow('db down')
    expect(deps.fetchClientMetadata).not.toHaveBeenCalled()
  })

  it('uses the real seams by default', async () => {
    const { DEFAULT_RESOLVE_CLIENT_DEPS } = await import('./clients')
    const store = await import('./store')
    const cimd = await import('./cimd')
    const limits = await import('./limits')
    expect(DEFAULT_RESOLVE_CLIENT_DEPS.findClient).toBe(store.findClient)
    expect(DEFAULT_RESOLVE_CLIENT_DEPS.upsertCimdClient).toBe(store.upsertCimdClient)
    expect(DEFAULT_RESOLVE_CLIENT_DEPS.cimdFetchLimit).toBe(limits.cimdFetchLimit)
    expect(DEFAULT_RESOLVE_CLIENT_DEPS.fetchClientMetadata).toBe(cimd.fetchClientMetadata)
    expect(DEFAULT_RESOLVE_CLIENT_DEPS.now()).toBeInstanceOf(Date)
    expect(Object.isFrozen(DEFAULT_RESOLVE_CLIENT_DEPS)).toBe(true)
  })
})

describe('resolveClient: Cybond’s own clients (#841)', () => {
  it.each([
    [EXTENSION_CLIENT_ID, EXTENSION_CLIENT],
    [APP_CLIENT_ID, APP_CLIENT],
  ])('answers %s without the store or a fetch', async (clientId, client) => {
    const deps = makeDeps({ ...dcrClient, redirectUris: ['https://app.example/cb'] })
    await expect(resolveClient(clientId, IP, deps)).resolves.toBe(client)
    expect(deps.findClient).not.toHaveBeenCalled()
    expect(deps.cimdFetchLimit).not.toHaveBeenCalled()
  })
})
