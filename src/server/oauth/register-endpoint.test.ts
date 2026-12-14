// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/oauth/register (RFC 7591, design §2.2). Public clients only,
// no secret stored or answered; the store and the limiter are fakes.

const store = vi.hoisted(() => ({ insertDcrClient: vi.fn() }))
const limits = vi.hoisted(() => ({ registerLimit: vi.fn() }))
const reportError = vi.hoisted(() => vi.fn())

vi.mock('./store', () => store)
vi.mock('./limits', () => limits)
vi.mock('@/lib/report-error', () => ({ reportError }))

import { OAUTH_BODY_MAX_BYTES } from './http'
import { handleRegister } from './register-endpoint'

/** A drizzle-shaped failure: its message and `params` carry what the query held. */
function leakyDbError(secret: string): Error {
  const error = new Error(`Failed query: select 1 where token_hash = $1\nparams: ${secret}`)
  return Object.assign(error, { params: [secret] })
}

/** What reportError got, as text: none of the query's params may be in it. */
function reportedText(): string {
  const [reported] = reportError.mock.lastCall as [Error]
  return `${reported.message} ${JSON.stringify(reported)}`
}

const APP = 'https://app.example/callback'
const CLIENT_ID = 'dcr_AAAAAAAAAAAAAAAAAAAAAA'

function register(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return handleRegister(
    new Request('https://cybond.test/api/oauth/register', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.7, 35.191.0.1',
        ...headers,
      },
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  limits.registerLimit.mockResolvedValue('ok')
  store.insertDcrClient.mockImplementation(
    async (input: { clientName: string; redirectUris: string[]; clientUri: string | null }) => ({
      id: CLIENT_ID,
      kind: 'dcr',
      ...input,
      metadataExpiresAt: null,
    }),
  )
})

describe('POST /api/oauth/register', () => {
  it('registers a public client and answers 201 with its id, never a secret', async () => {
    const res = await register({
      client_name: 'Claude',
      redirect_uris: [APP],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'cybond.read cybond.write',
    })
    expect(res.status).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toEqual({
      client_id: CLIENT_ID,
      client_id_issued_at: expect.any(Number),
      client_name: 'Claude',
      redirect_uris: [APP],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    expect(body).not.toHaveProperty('client_secret')
    expect(store.insertDcrClient).toHaveBeenCalledWith({
      clientName: 'Claude',
      redirectUris: [APP],
      clientUri: null,
    })
    expect(limits.registerLimit).toHaveBeenCalledWith('198.51.100.7')
  })

  it('stores the cleaned name and answers it (phishing client names, §11)', async () => {
    const res = await register({ client_name: 'Goo\u202egle\u0000', redirect_uris: [APP] })
    expect(await res.json()).toMatchObject({ client_name: 'Google' })
    expect(store.insertDcrClient).toHaveBeenCalledWith(
      expect.objectContaining({ clientName: 'Google' }),
    )
  })

  it('answers client_uri when one was registered', async () => {
    const res = await register({ redirect_uris: [APP], client_uri: 'https://app.example/' })
    expect(await res.json()).toMatchObject({ client_uri: 'https://app.example/' })
  })

  it('ignores the RFC 7591 display fields it does not store', async () => {
    const res = await register({
      redirect_uris: [APP],
      logo_uri: 'https://app.example/logo.png',
      tos_uri: 'https://app.example/tos',
      policy_uri: 'https://app.example/privacy',
      contacts: ['ops@app.example'],
      software_id: 'app',
      software_version: '1.0',
    })
    expect(res.status).toBe(201)
  })

  it.each([
    ['an unknown field', { redirect_uris: [APP], jwks_uri: 'https://app.example/jwks' }],
    [
      'a confidential auth method',
      { redirect_uris: [APP], token_endpoint_auth_method: 'client_secret_basic' },
    ],
    ['an unsupported grant', { redirect_uris: [APP], grant_types: ['client_credentials'] }],
    ['an unsupported response type', { redirect_uris: [APP], response_types: ['token'] }],
    ['a non-string name', { redirect_uris: [APP], client_name: 7 }],
    ['a name longer than 80', { redirect_uris: [APP], client_name: 'n'.repeat(81) }],
    ['an http client_uri', { redirect_uris: [APP], client_uri: 'http://app.example/' }],
    ['an array body', [APP]],
  ])('refuses %s with invalid_client_metadata', async (_, body) => {
    const res = await register(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_client_metadata' })
    expect(store.insertDcrClient).not.toHaveBeenCalled()
  })

  it.each([
    ['no redirect_uris', {}],
    ['a non-array redirect_uris', { redirect_uris: APP }],
    ['an empty list', { redirect_uris: [] }],
    ['six URIs', { redirect_uris: Array.from({ length: 6 }, (_, i) => `${APP}${i}`) }],
    ['a plain-http non-loopback URI', { redirect_uris: ['http://app.example/cb'] }],
    ['a custom scheme', { redirect_uris: ['com.example.app:/cb'] }],
    ['a fragment', { redirect_uris: [`${APP}#x`] }],
  ])('refuses %s with invalid_redirect_uri (open redirect, §11)', async (_, body) => {
    const res = await register(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_redirect_uri' })
    expect(store.insertDcrClient).not.toHaveBeenCalled()
  })

  it('refuses a body that is not JSON', async () => {
    const res = await register('{nope')
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_client_metadata' })
  })

  it('refuses another content type', async () => {
    const res = await register('redirect_uris=x', {
      'content-type': 'application/x-www-form-urlencoded',
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' })
  })

  it('refuses a body over 8 KiB with 413 before parsing it (large bodies, §11)', async () => {
    const res = await register({
      redirect_uris: [APP],
      client_name: 'n'.repeat(OAUTH_BODY_MAX_BYTES),
    })
    expect(res.status).toBe(413)
    expect(store.insertDcrClient).not.toHaveBeenCalled()
  })

  it('answers 429 when the IP is over its limit, before reading the body', async () => {
    limits.registerLimit.mockResolvedValueOnce('limited')
    const res = await register({ redirect_uris: [APP] })
    expect(res.status).toBe(429)
    expect(store.insertDcrClient).not.toHaveBeenCalled()
  })

  it('fails CLOSED with 503 when the limiter is down (DCR abuse, §11)', async () => {
    limits.registerLimit.mockResolvedValueOnce('unavailable')
    const res = await register({ redirect_uris: [APP] })
    expect(res.status).toBe(503)
    expect(store.insertDcrClient).not.toHaveBeenCalled()
  })

  it('answers 500 server_error when the store fails, and reports it', async () => {
    store.insertDcrClient.mockRejectedValueOnce(leakyDbError('dcr_secret-id'))
    const res = await register({ redirect_uris: [APP] })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'server_error' })
    expect(reportError).toHaveBeenCalled()
    expect(reportedText()).not.toContain('dcr_secret-id')
  })
})
