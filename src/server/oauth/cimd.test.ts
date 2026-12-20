// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The client metadata document fetch (design §2.2, §10) and its SSRF guard
// (§11 "DCR / CIMD abuse, SSRF"). The resolver and the transport are stubs:
// no test here touches DNS or the network.

const log = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: log }))

import {
  CIMD_MAX_BYTES,
  CIMD_MAX_CACHE_SECONDS,
  CIMD_MIN_CACHE_SECONDS,
  CIMD_TIMEOUT_MS,
  cacheSecondsOf,
  fetchClientMetadata,
  isBlockedAddress,
  isCimdClientId,
  type CimdDeps,
  type CimdResponse,
} from './cimd'

const CLIENT_ID = 'https://client.example/oauth/metadata.json'
const REDIRECT = 'https://client.example/callback'
const PUBLIC_V4 = '93.184.215.14'
const PUBLIC_V6 = '2606:4700::6810:84e5'

const DOCUMENT = {
  client_id: CLIENT_ID,
  client_name: 'Example Client',
  redirect_uris: [REDIRECT],
  client_uri: 'https://client.example/',
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  logo_uri: 'https://client.example/logo.png',
}

function ok(body: unknown, overrides: Partial<CimdResponse> = {}): CimdResponse {
  return {
    status: 200,
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'max-age=3600',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...overrides,
  }
}

function deps(
  addresses: readonly string[] = [PUBLIC_V4],
  response: CimdResponse = ok(DOCUMENT),
): CimdDeps & { resolve: ReturnType<typeof vi.fn>; transport: ReturnType<typeof vi.fn> } {
  return {
    resolve: vi.fn().mockResolvedValue(addresses),
    transport: vi.fn().mockResolvedValue(response),
  }
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.useRealTimers())

describe('isBlockedAddress (SSRF table, §11)', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback range'],
    ['10.1.2.3', 'private 10/8'],
    ['172.16.0.1', 'private 172.16/12'],
    ['172.31.255.255', 'private 172.16/12 top'],
    ['192.168.1.1', 'private 192.168/16'],
    ['169.254.169.254', 'cloud metadata (link-local)'],
    ['169.254.0.1', 'link-local'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['100.100.100.200', 'metadata inside CGNAT'],
    ['0.0.0.0', 'this network'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['192.0.2.1', 'documentation'],
    ['198.18.0.1', 'benchmarking'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
    ['::1', 'IPv6 loopback'],
    ['::', 'IPv6 unspecified'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:169.254.169.254', 'IPv4-mapped metadata'],
    ['::ffff:8.8.8.8', 'any IPv4-mapped address'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 of metadata'],
    ['::ffff:0:7f00:1', 'SIIT-translated loopback (::ffff:0:0:0/96)'],
    ['::ffff:0:a9fe:a9fe', 'SIIT-translated metadata'],
    ['fe80::1', 'IPv6 link-local'],
    ['fc00::1', 'unique local'],
    ['fd00:ec2::254', 'AWS IPv6 metadata (unique local)'],
    ['ff02::1', 'IPv6 multicast'],
    ['2001:db8::1', 'IPv6 documentation'],
    ['2002:7f00:1::', '6to4 embedding loopback'],
    ['not-an-ip', 'not an address at all'],
  ])('blocks %s (%s)', (address) => {
    expect(isBlockedAddress(address)).toBe(true)
  })

  it.each([PUBLIC_V4, '8.8.8.8', '172.32.0.1', '100.128.0.1', PUBLIC_V6, '2a00:1450:4001::200e'])(
    'allows the public address %s',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false)
    },
  )
})

describe('isCimdClientId', () => {
  it.each([CLIENT_ID, 'https://client.example/m', 'https://client.example/m?v=2'])(
    'accepts %s',
    (id) => {
      expect(isCimdClientId(id)).toBe(true)
    },
  )

  it.each([
    ['http://client.example/m', 'not https'],
    ['https://client.example:8443/m', 'not port 443'],
    ['https://client.example:443/m', 'not canonical (explicit default port)'],
    ['https://CLIENT.example/m', 'not canonical (host case)'],
    ['https://client.example/a/../m', 'dot segments'],
    ['https://client.example/', 'no path'],
    ['https://client.example', 'no path, not canonical'],
    ['https://client.example/m#x', 'fragment'],
    ['https://client.example/m#', 'empty fragment'],
    ['https://user@client.example/m', 'userinfo'],
    ['https://127.0.0.1/m', 'IPv4 literal'],
    ['https://[::1]/m', 'IPv6 literal'],
    ['https://2130706433/m', 'numeric host'],
    ['dcr_abc', 'a DCR id'],
    [`https://client.example/${'a'.repeat(2048)}`, 'too long'],
  ])('refuses %s (%s)', (id) => {
    expect(isCimdClientId(id)).toBe(false)
  })
})

describe('isCimdClientId length', () => {
  // oauth_clients_id_length: a stored id is at most 255 characters.
  const base = 'https://client.example/'
  it('accepts an id of exactly 255 characters and refuses 256', () => {
    expect(isCimdClientId(`${base}${'a'.repeat(255 - base.length)}`)).toBe(true)
    expect(isCimdClientId(`${base}${'a'.repeat(256 - base.length)}`)).toBe(false)
  })
})

describe('cacheSecondsOf', () => {
  it.each([
    ['max-age=3600', 3600],
    ['public, max-age=7200', 7200],
    ['max-age=10', CIMD_MIN_CACHE_SECONDS],
    ['max-age=9999999', CIMD_MAX_CACHE_SECONDS],
    ['public', CIMD_MIN_CACHE_SECONDS],
    ['no-store', CIMD_MIN_CACHE_SECONDS],
    ['no-cache, max-age=3600', CIMD_MIN_CACHE_SECONDS],
    [null, CIMD_MIN_CACHE_SECONDS],
  ])('%j → %d seconds', (header, seconds) => {
    expect(cacheSecondsOf(header)).toBe(seconds)
  })
})

describe('fetchClientMetadata', () => {
  it('resolves, pins the vetted address, fetches and answers the client to store', async () => {
    const d = deps()
    expect(await fetchClientMetadata(CLIENT_ID, d)).toEqual({
      id: CLIENT_ID,
      clientName: 'Example Client',
      redirectUris: [REDIRECT],
      clientUri: 'https://client.example/',
      cacheSeconds: 3600,
    })
    expect(d.resolve).toHaveBeenCalledWith('client.example')
    expect(d.transport).toHaveBeenCalledWith({
      url: new URL(CLIENT_ID),
      address: PUBLIC_V4,
      maxBytes: CIMD_MAX_BYTES,
      signal: expect.any(AbortSignal),
    })
  })

  it('cleans the document name (phishing client names, §11)', async () => {
    const d = deps([PUBLIC_V6], ok({ ...DOCUMENT, client_name: 'Goo\u202egle' }))
    expect(await fetchClientMetadata(CLIENT_ID, d)).toMatchObject({ clientName: 'Google' })
  })

  it('never resolves or fetches a client id that is not a CIMD URL', async () => {
    const d = deps()
    expect(await fetchClientMetadata('http://client.example/m', d)).toBeNull()
    expect(d.resolve).not.toHaveBeenCalled()
  })

  it.each([
    [['127.0.0.1'], 'loopback'],
    [['169.254.169.254'], 'metadata'],
    [[PUBLIC_V4, '10.0.0.1'], 'one private address among public ones'],
    [[], 'no address'],
  ])('never fetches when the host resolves to %j (%s)', async (addresses) => {
    const d = deps(addresses)
    expect(await fetchClientMetadata(CLIENT_ID, d)).toBeNull()
    expect(d.transport).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: CLIENT_ID }),
      'CIMD fetch refused',
    )
  })

  it.each([
    ['a redirect', ok(DOCUMENT, { status: 302 })],
    ['a 404', ok(DOCUMENT, { status: 404 })],
    ['a non-JSON content type', ok(DOCUMENT, { contentType: 'text/html' })],
    ['no content type', ok(DOCUMENT, { contentType: null })],
    ['a body over the cap', ok(DOCUMENT, { body: null })],
    ['a body that is not JSON', ok('{nope')],
    ['another client_id', ok({ ...DOCUMENT, client_id: 'https://evil.example/m' })],
    ['a client_id differing in case', ok({ ...DOCUMENT, client_id: CLIENT_ID.toUpperCase() })],
    ['no redirect URIs', ok({ ...DOCUMENT, redirect_uris: [] })],
    ['a refused redirect URI', ok({ ...DOCUMENT, redirect_uris: ['http://client.example/cb'] })],
    [
      'a confidential auth method',
      ok({ ...DOCUMENT, token_endpoint_auth_method: 'private_key_jwt' }),
    ],
    ['a client secret', ok({ ...DOCUMENT, client_secret: 's' })],
    ['an array', ok([DOCUMENT])],
  ])('refuses %s', async (_, response) => {
    expect(await fetchClientMetadata(CLIENT_ID, deps([PUBLIC_V4], response))).toBeNull()
  })

  it('answers null when the resolver or the transport throws', async () => {
    const failingDns = deps()
    failingDns.resolve.mockRejectedValueOnce(new Error('ENOTFOUND'))
    expect(await fetchClientMetadata(CLIENT_ID, failingDns)).toBeNull()
    const failingTls = deps()
    failingTls.transport.mockRejectedValueOnce(new Error('certificate has expired'))
    expect(await fetchClientMetadata(CLIENT_ID, failingTls)).toBeNull()
  })

  it(`gives up after ${CIMD_TIMEOUT_MS} ms and aborts the request`, async () => {
    vi.useFakeTimers()
    let seen: AbortSignal | undefined
    const d = deps()
    d.transport.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
      seen = signal
      return new Promise(() => {})
    })
    const pending = fetchClientMetadata(CLIENT_ID, d)
    await vi.advanceTimersByTimeAsync(CIMD_TIMEOUT_MS)
    expect(await pending).toBeNull()
    expect(seen?.aborted).toBe(true)
  })

  it('counts DNS time against the same deadline', async () => {
    vi.useFakeTimers()
    const d = deps()
    d.resolve.mockImplementationOnce(() => new Promise(() => {}))
    const pending = fetchClientMetadata(CLIENT_ID, d)
    await vi.advanceTimersByTimeAsync(CIMD_TIMEOUT_MS)
    expect(await pending).toBeNull()
    expect(d.transport).not.toHaveBeenCalled()
  })
})
