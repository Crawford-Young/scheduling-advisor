// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/oauth/revoke (RFC 7009, design §2.5). The token service is real;
// the store's one statement is a fake.

const store = vi.hoisted(() => ({ revokeFamily: vi.fn() }))
const limits = vi.hoisted(() => ({ revokeLimit: vi.fn() }))
const reportError = vi.hoisted(() => vi.fn())

vi.mock('./store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store')>()),
  ...store,
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('./limits', () => limits)
vi.mock('@/lib/report-error', () => ({ reportError }))

import { hashSecret } from './crypto'
import { OAUTH_BODY_MAX_BYTES } from './http'
import { handleRevoke } from './revoke-endpoint'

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

const CLIENT = 'dcr_service-client'
const TOKEN = 'cyb_rt_some-refresh-token'
const ENDPOINT = 'https://cybond.test/api/oauth/revoke'
const FORM = { 'content-type': 'application/x-www-form-urlencoded' }

function revoke(
  params: Record<string, string> | string,
  headers: Record<string, string> = FORM,
  url = ENDPOINT,
): Promise<Response> {
  const body = typeof params === 'string' ? params : new URLSearchParams(params).toString()
  return handleRevoke(
    new Request(url, {
      method: 'POST',
      body,
      headers: { 'x-forwarded-for': '198.51.100.7, 35.191.0.1', ...headers },
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  limits.revokeLimit.mockResolvedValue('ok')
  store.revokeFamily.mockResolvedValue(2)
})

describe('POST /api/oauth/revoke', () => {
  it("revokes the token's family by hash and answers 200 with no body", async () => {
    const res = await revoke({ token: TOKEN, token_type_hint: 'refresh_token', client_id: CLIENT })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toBe('')
    expect(store.revokeFamily).toHaveBeenCalledWith(hashSecret(TOKEN), CLIENT)
    expect(limits.revokeLimit).toHaveBeenCalledWith('198.51.100.7')
  })

  it('answers the same 200 for an unknown token (no oracle)', async () => {
    store.revokeFamily.mockResolvedValueOnce(0)
    const res = await revoke({ token: 'garbage', client_id: CLIENT })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  it('ignores an unknown token_type_hint (RFC 7009 §2.1)', async () => {
    const res = await revoke({ token: TOKEN, token_type_hint: 'id_token', client_id: CLIENT })
    expect(res.status).toBe(200)
  })

  it.each([
    ['token', { client_id: CLIENT }],
    ['client_id', { token: TOKEN }],
  ])('answers 400 invalid_request without %s', async (_, params) => {
    const res = await revoke(params)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_request' })
    expect(store.revokeFamily).not.toHaveBeenCalled()
  })

  it('refuses a token in the query string with 400 (query token)', async () => {
    const res = await revoke({ client_id: CLIENT }, FORM, `${ENDPOINT}?token=${TOKEN}`)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'invalid_request' })
    expect(store.revokeFamily).not.toHaveBeenCalled()
  })

  it('refuses another content type, a repeated parameter and a body over 8 KiB', async () => {
    expect(
      (await revoke(JSON.stringify({ token: TOKEN }), { 'content-type': 'application/json' }))
        .status,
    ).toBe(400)
    expect((await revoke(`token=a&token=b&client_id=${CLIENT}`)).status).toBe(400)
    expect(
      (await revoke({ token: 'x'.repeat(OAUTH_BODY_MAX_BYTES), client_id: CLIENT })).status,
    ).toBe(413)
    expect(store.revokeFamily).not.toHaveBeenCalled()
  })

  it('answers 429 when the IP is over its limit', async () => {
    limits.revokeLimit.mockResolvedValueOnce('limited')
    const res = await revoke({ token: TOKEN, client_id: CLIENT })
    expect(res.status).toBe(429)
    expect(store.revokeFamily).not.toHaveBeenCalled()
  })

  it('answers 503 when the store fails, and reports it', async () => {
    store.revokeFamily.mockRejectedValueOnce(leakyDbError('e'.repeat(64)))
    const res = await revoke({ token: TOKEN, client_id: CLIENT })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'temporarily_unavailable' })
    expect(reportError).toHaveBeenCalled()
    expect(reportedText()).not.toContain('e'.repeat(64))
  })
})
