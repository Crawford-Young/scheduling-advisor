// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/oauth/token (design §2.4). The REAL token service (tokens.ts)
// runs over a fake store, so PKCE, rotation and reuse are exercised through
// the endpoint; tests/integration/oauth-store.pg.test.ts runs the store's SQL.

const store = vi.hoisted(() => ({
  findCode: vi.fn(),
  spendCode: vi.fn(),
  redeemCode: vi.fn(),
  revokeCodeFamily: vi.fn(),
  findRefreshToken: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeReusedFamily: vi.fn(),
}))
const limits = vi.hoisted(() => ({ tokenMintLimit: vi.fn(), tokenRefreshLimit: vi.fn() }))
const log = vi.hoisted(() => ({ warn: vi.fn() }))
const reportError = vi.hoisted(() => vi.fn())

vi.mock('./store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store')>()),
  ...store,
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('./limits', () => limits)
vi.mock('@/lib/logger', () => ({ logger: log }))
vi.mock('@/lib/report-error', () => ({ reportError }))

import { SITE_URL } from '@/lib/site-routes'
import { API_RESOURCE, BLOCKER_RESOURCE, MCP_RESOURCE } from './config'
import { APP_CLIENT_ID, APP_REDIRECT_URI } from './app-client'
import { EXTENSION_CLIENT_ID, EXTENSION_REDIRECT_URI } from './extension-client'
import { REFRESH_TOKEN_PREFIX, hashSecret, pkceChallengeOf, randomToken } from './crypto'
import { OAUTH_BODY_MAX_BYTES } from './http'
import type { CodeRecord, RefreshRecord } from './store'
import { handleToken } from './token-endpoint'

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

const USER = '0d000000-0000-4000-8000-00000000000d'
const GRANT = '1a000000-0000-4000-8000-00000000001a'
const CLIENT = 'dcr_service-client'
const REDIRECT = 'https://client.example.test/cb'
const VERIFIER = randomToken()
const CODE_VALUE = 'the-code'
const OLD_REFRESH = `${REFRESH_TOKEN_PREFIX}old`

const CODE: CodeRecord = {
  grantId: GRANT,
  userId: USER,
  clientId: CLIENT,
  redirectUri: REDIRECT,
  codeChallenge: pkceChallengeOf(VERIFIER),
  resource: MCP_RESOURCE,
  scopes: ['cybond.read', 'cybond.write'],
  used: false,
  expired: false,
  grantLive: true,
  plan: 'pro',
}

const REFRESH: RefreshRecord = {
  userId: USER,
  grantId: GRANT,
  clientId: CLIENT,
  scopes: ['cybond.read', 'cybond.write'],
  resource: MCP_RESOURCE,
  revokedReason: null,
  live: true,
  grantLive: true,
  plan: 'pro',
}

const CODE_GRANT = {
  grant_type: 'authorization_code',
  code: CODE_VALUE,
  code_verifier: VERIFIER,
  client_id: CLIENT,
  redirect_uri: REDIRECT,
}

const REFRESH_GRANT = { grant_type: 'refresh_token', refresh_token: OLD_REFRESH, client_id: CLIENT }

const FORM = { 'content-type': 'application/x-www-form-urlencoded' }
const ENDPOINT = `${SITE_URL}/api/oauth/token`

function token(
  params: Record<string, string> | string,
  headers: Record<string, string> = FORM,
  url = ENDPOINT,
): Promise<Response> {
  const body = typeof params === 'string' ? params : new URLSearchParams(params).toString()
  return handleToken(
    new Request(url, {
      method: 'POST',
      body,
      headers: { 'x-forwarded-for': '198.51.100.7', ...headers },
    }),
  )
}

async function expectError(res: Response, error: string, status = 400): Promise<void> {
  expect(res.status).toBe(status)
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(res.headers.get('pragma')).toBe('no-cache')
  expect(await res.json()).toMatchObject({ error })
}

beforeEach(() => {
  vi.clearAllMocks()
  limits.tokenMintLimit.mockResolvedValue('ok')
  limits.tokenRefreshLimit.mockResolvedValue('ok')
  store.findCode.mockResolvedValue(CODE)
  store.spendCode.mockResolvedValue(true)
  store.redeemCode.mockResolvedValue({ spent: true, issued: true })
  store.revokeCodeFamily.mockResolvedValue(2)
  store.findRefreshToken.mockResolvedValue(REFRESH)
  store.rotateRefreshToken.mockResolvedValue(true)
  store.revokeReusedFamily.mockResolvedValue({ userId: USER, grantId: GRANT })
})

describe('POST /api/oauth/token: authorization_code (PKCE through exchange)', () => {
  it('issues a Bearer pair for the right verifier, never cached', async () => {
    const res = await token(CODE_GRANT)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('pragma')).toBe('no-cache')
    expect(await res.json()).toEqual({
      access_token: expect.stringMatching(/^cyb_at_/),
      token_type: 'Bearer',
      expires_in: 1800,
      refresh_token: expect.stringMatching(/^cyb_rt_/),
      scope: 'cybond.read cybond.write',
    })
    expect(store.findCode).toHaveBeenCalledWith(hashSecret(CODE_VALUE))
    expect(limits.tokenMintLimit).toHaveBeenCalledWith('198.51.100.7')
    expect(limits.tokenRefreshLimit).not.toHaveBeenCalled()
  })

  it('accepts the resource in any scheme/host case (normalised before compare)', async () => {
    const res = await token({ ...CODE_GRANT, resource: 'HTTPS://Cybond.CrawfordYoung.dev/api/mcp' })
    expect(res.status).toBe(200)
  })

  it('answers invalid_grant for a wrong verifier, and the code is spent (code interception, §11)', async () => {
    await expectError(await token({ ...CODE_GRANT, code_verifier: randomToken() }), 'invalid_grant')
    expect(store.spendCode).toHaveBeenCalledWith(hashSecret(CODE_VALUE))
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it('answers invalid_grant for a verifier outside the RFC 7636 alphabet', async () => {
    await expectError(await token({ ...CODE_GRANT, code_verifier: 'short' }), 'invalid_grant')
  })

  it('answers invalid_grant for another client or redirect URI', async () => {
    await expectError(await token({ ...CODE_GRANT, client_id: 'dcr_other' }), 'invalid_grant')
    await expectError(
      await token({ ...CODE_GRANT, redirect_uri: `${REDIRECT}/x` }),
      'invalid_grant',
    )
  })

  it('answers invalid_grant for an unknown or expired code', async () => {
    store.findCode.mockResolvedValueOnce(null)
    await expectError(await token(CODE_GRANT), 'invalid_grant')
    store.findCode.mockResolvedValueOnce({ ...CODE, expired: true })
    await expectError(await token(CODE_GRANT), 'invalid_grant')
  })

  it('revokes the family on a replayed code (code replay, §11)', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, used: true })
    await expectError(await token(CODE_GRANT), 'invalid_grant')
    expect(store.revokeCodeFamily).toHaveBeenCalledWith(hashSecret(CODE_VALUE))
  })

  it('answers invalid_grant naming the plan when it is not active', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, plan: null })
    const res = await token(CODE_GRANT)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'Cybond plan not active',
    })
  })

  it('answers invalid_target for another resource, before touching the code', async () => {
    await expectError(
      await token({ ...CODE_GRANT, resource: 'https://other.example/api/mcp' }),
      'invalid_target',
    )
    await expectError(
      await token({ ...CODE_GRANT, resource: `${MCP_RESOURCE}#f` }),
      'invalid_target',
    )
    expect(store.findCode).not.toHaveBeenCalled()
  })

  it.each(['code', 'code_verifier', 'redirect_uri', 'client_id'])(
    'answers invalid_request without %s',
    async (missing) => {
      const params: Record<string, string> = { ...CODE_GRANT }
      delete params[missing]
      await expectError(await token(params), 'invalid_request')
      expect(store.findCode).not.toHaveBeenCalled()
    },
  )
})

describe('POST /api/oauth/token: refresh_token', () => {
  it('rotates and issues a pair with the same scopes', async () => {
    const res = await token(REFRESH_GRANT)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      token_type: 'Bearer',
      scope: 'cybond.read cybond.write',
    })
    expect(store.rotateRefreshToken).toHaveBeenCalledWith(
      expect.objectContaining({ tokenHash: hashSecret(OLD_REFRESH), clientId: CLIENT }),
    )
    // Its own, larger per-IP allowance: a hosted client's refreshes never
    // spend the code-exchange bucket.
    expect(limits.tokenRefreshLimit).toHaveBeenCalledWith('198.51.100.7')
    expect(limits.tokenMintLimit).not.toHaveBeenCalled()
  })

  it('narrows to a requested subset of scopes', async () => {
    const res = await token({ ...REFRESH_GRANT, scope: 'cybond.read' })
    expect(await res.json()).toMatchObject({ scope: 'cybond.read' })
  })

  it('answers invalid_scope for an unknown scope, and for a widened one', async () => {
    await expectError(await token({ ...REFRESH_GRANT, scope: 'admin' }), 'invalid_scope')
    await expectError(await token({ ...REFRESH_GRANT, scope: 'cybond.checkins' }), 'invalid_scope')
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('kills the family on reuse, and both sides get invalid_grant (stolen refresh token, §11)', async () => {
    store.findRefreshToken.mockResolvedValue({ ...REFRESH, revokedReason: 'rotated', live: false })
    await expectError(await token(REFRESH_GRANT), 'invalid_grant')
    expect(store.revokeReusedFamily).toHaveBeenCalledWith(hashSecret(OLD_REFRESH))
    store.findRefreshToken.mockResolvedValue({
      ...REFRESH,
      revokedReason: 'code_replay',
      live: false,
    })
    await expectError(
      await token({ ...REFRESH_GRANT, refresh_token: `${REFRESH_TOKEN_PREFIX}new` }),
      'invalid_grant',
    )
  })

  it('answers invalid_grant for another client', async () => {
    await expectError(await token({ ...REFRESH_GRANT, client_id: 'dcr_other' }), 'invalid_grant')
  })

  it('answers invalid_target for another resource', async () => {
    await expectError(
      await token({ ...REFRESH_GRANT, resource: 'https://other.example/api/mcp' }),
      'invalid_target',
    )
  })

  it('answers invalid_grant naming the plan when it lapsed; the token is not spent', async () => {
    store.findRefreshToken.mockResolvedValueOnce({ ...REFRESH, plan: null })
    expect(await (await token(REFRESH_GRANT)).json()).toEqual({
      error: 'invalid_grant',
      error_description: 'Cybond plan not active',
    })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('answers invalid_request without refresh_token', async () => {
    await expectError(
      await token({ grant_type: 'refresh_token', client_id: CLIENT }),
      'invalid_request',
    )
  })
})

describe('POST /api/oauth/token: request shape', () => {
  it('refuses any query string with 400 invalid_request, before reading the body (query token)', async () => {
    const res = await token(CODE_GRANT, FORM, `${ENDPOINT}?code=${CODE_VALUE}`)
    await expectError(res, 'invalid_request')
    expect(limits.tokenMintLimit).not.toHaveBeenCalled()
    expect(limits.tokenRefreshLimit).not.toHaveBeenCalled()
    expect(store.findCode).not.toHaveBeenCalled()
  })

  it('refuses a JSON body: form-encoded only', async () => {
    const res = await token(JSON.stringify(CODE_GRANT), { 'content-type': 'application/json' })
    await expectError(res, 'invalid_request')
  })

  it('refuses a body over 8 KiB with 413 (large bodies, §11)', async () => {
    const res = await token({ ...CODE_GRANT, pad: 'x'.repeat(OAUTH_BODY_MAX_BYTES) })
    await expectError(res, 'invalid_request', 413)
    expect(store.findCode).not.toHaveBeenCalled()
  })

  it('refuses a parameter sent twice', async () => {
    const res = await token(`${new URLSearchParams(CODE_GRANT).toString()}&code=other`)
    await expectError(res, 'invalid_request')
  })

  it('answers invalid_request without grant_type, unsupported_grant_type for another', async () => {
    await expectError(await token({ client_id: CLIENT }), 'invalid_request')
    await expectError(
      await token({ grant_type: 'client_credentials', client_id: CLIENT }),
      'unsupported_grant_type',
    )
    await expectError(
      await token({ ...CODE_GRANT, grant_type: 'password' }),
      'unsupported_grant_type',
    )
  })

  it('counts a request with no client by IP only', async () => {
    await token({ grant_type: 'refresh_token' })
    expect(limits.tokenRefreshLimit).toHaveBeenCalledWith('198.51.100.7')
  })

  // Only an exact refresh_token grant reaches the larger allowance: anything
  // else, malformed or unknown, spends the tight code-exchange bucket.
  it.each([
    ['no grant_type', { client_id: CLIENT }],
    ['an unknown grant_type', { grant_type: 'client_credentials', client_id: CLIENT }],
    ['a refresh grant_type in another case', { ...REFRESH_GRANT, grant_type: 'Refresh_Token' }],
  ])('counts %s on the code-exchange bucket', async (_, params) => {
    await token(params)
    expect(limits.tokenMintLimit).toHaveBeenCalledWith('198.51.100.7')
    expect(limits.tokenRefreshLimit).not.toHaveBeenCalled()
  })

  it('answers 429 slow_down when a refresh is over its limit, rotating nothing', async () => {
    limits.tokenRefreshLimit.mockResolvedValueOnce('limited')
    await expectError(await token(REFRESH_GRANT), 'slow_down', 429)
    expect(store.findRefreshToken).not.toHaveBeenCalled()
  })

  it('fails a refresh CLOSED with 503 when its limiter is down (limiter outage, §11)', async () => {
    limits.tokenRefreshLimit.mockResolvedValueOnce('unavailable')
    await expectError(await token(REFRESH_GRANT), 'temporarily_unavailable', 503)
    expect(store.findRefreshToken).not.toHaveBeenCalled()
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('answers 429 slow_down when over the limit, minting nothing', async () => {
    limits.tokenMintLimit.mockResolvedValueOnce('limited')
    await expectError(await token(CODE_GRANT), 'slow_down', 429)
    expect(store.findCode).not.toHaveBeenCalled()
  })

  it('fails CLOSED with 503 when the limiter is down (limiter outage, §11)', async () => {
    limits.tokenMintLimit.mockResolvedValueOnce('unavailable')
    await expectError(await token(CODE_GRANT), 'temporarily_unavailable', 503)
    expect(store.findCode).not.toHaveBeenCalled()
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it('answers 500 server_error when the store fails, issuing nothing (minting fails closed)', async () => {
    store.redeemCode.mockRejectedValueOnce(leakyDbError('a'.repeat(64)))
    const res = await token(CODE_GRANT)
    await expectError(res, 'server_error', 500)
    expect(reportError).toHaveBeenCalled()
    expect(reportedText()).not.toContain('a'.repeat(64))
    expect(reportedText()).not.toContain('Failed query')
  })
})

describe('the browser extension (#841)', () => {
  const blockerCode: CodeRecord = {
    ...CODE,
    clientId: EXTENSION_CLIENT_ID,
    redirectUri: EXTENSION_REDIRECT_URI,
    resource: BLOCKER_RESOURCE,
    scopes: ['blocker:read'],
  }
  const blockerRefresh: RefreshRecord = {
    ...REFRESH,
    clientId: EXTENSION_CLIENT_ID,
    resource: BLOCKER_RESOURCE,
    scopes: ['blocker:read'],
  }
  const post = (params: Record<string, string>) =>
    handleToken(
      new Request(`${SITE_URL}/api/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
      }),
    )
  const code = (change: Record<string, string> = {}) =>
    post({
      grant_type: 'authorization_code',
      code: CODE_VALUE,
      code_verifier: VERIFIER,
      redirect_uri: EXTENSION_REDIRECT_URI,
      client_id: EXTENSION_CLIENT_ID,
      ...change,
    })
  const refresh = (change: Record<string, string> = {}) =>
    post({
      grant_type: 'refresh_token',
      refresh_token: OLD_REFRESH,
      client_id: EXTENSION_CLIENT_ID,
      ...change,
    })

  beforeEach(() => {
    store.findCode.mockResolvedValue(blockerCode)
    store.redeemCode.mockResolvedValue({ spent: true, issued: true })
    store.spendCode.mockResolvedValue(true)
    store.findRefreshToken.mockResolvedValue(blockerRefresh)
    store.rotateRefreshToken.mockResolvedValue(true)
    limits.tokenMintLimit.mockResolvedValue('ok')
    limits.tokenRefreshLimit.mockResolvedValue('ok')
  })

  it('gets a blocker:read token for its code, its resource named or not', async () => {
    const changes: readonly Record<string, string>[] = [{}, { resource: BLOCKER_RESOURCE }]
    for (const change of changes) {
      const response = await code(change)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ scope: 'blocker:read' })
    }
  })

  it('keeps blocker:read on refresh, asked for or not', async () => {
    const changes: readonly Record<string, string>[] = [{}, { scope: 'blocker:read' }]
    for (const change of changes) {
      const response = await refresh(change)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ scope: 'blocker:read' })
    }
  })

  it.each([
    [{ scope: 'cybond.read' }, 'invalid_scope'],
    [{ scope: 'blocker:read cybond.read' }, 'invalid_scope'],
    [{ resource: MCP_RESOURCE }, 'invalid_target'],
  ])('cannot cross to the calendar on refresh: %j', async (change, error) => {
    const response = await refresh(change as Record<string, string>)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('cannot redeem its code for the calendar', async () => {
    const response = await code({ resource: MCP_RESOURCE })
    expect(await response.json()).toMatchObject({ error: 'invalid_target' })
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it.each([
    [{ scope: 'blocker:read' }, 'invalid_scope'],
    [{ scope: 'cybond.read blocker:read' }, 'invalid_scope'],
    [{ resource: BLOCKER_RESOURCE }, 'invalid_target'],
  ])('gives another client nothing of it on refresh: %j', async (change, error) => {
    store.findRefreshToken.mockResolvedValue(REFRESH)
    const response = await refresh({ client_id: CLIENT, ...change } as Record<string, string>)
    expect(await response.json()).toMatchObject({ error })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('answers no token to a client naming another client’s refresh token', async () => {
    const asOther = await refresh({ client_id: CLIENT })
    expect(await asOther.json()).toMatchObject({ error: 'invalid_grant' })
    store.findRefreshToken.mockResolvedValue(REFRESH)
    const asExtension = await refresh({ scope: 'blocker:read' })
    expect(await asExtension.json()).toMatchObject({ error: 'invalid_grant' })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })
})

describe('the phone app', () => {
  const APP = { clientId: APP_CLIENT_ID, resource: API_RESOURCE, scopes: ['app:use'] } as const
  const APP_CODE_GRANT = {
    ...CODE_GRANT,
    client_id: APP_CLIENT_ID,
    redirect_uri: APP_REDIRECT_URI,
  }
  const APP_REFRESH_GRANT = { ...REFRESH_GRANT, client_id: APP_CLIENT_ID }

  beforeEach(() => {
    store.findCode.mockResolvedValue({ ...CODE, ...APP, redirectUri: APP_REDIRECT_URI, plan: null })
    store.findRefreshToken.mockResolvedValue({ ...REFRESH, ...APP, plan: null })
  })

  it('gets and refreshes an app:use token, with no plan', async () => {
    for (const grant of [APP_CODE_GRANT, { ...APP_CODE_GRANT, resource: API_RESOURCE }]) {
      const issued = await token(grant)
      expect(issued.status).toBe(200)
      expect(await issued.json()).toMatchObject({ scope: 'app:use' })
    }
    for (const grant of [APP_REFRESH_GRANT, { ...APP_REFRESH_GRANT, scope: 'app:use' }]) {
      const renewed = await token(grant)
      expect(renewed.status).toBe(200)
      expect(await renewed.json()).toMatchObject({ scope: 'app:use' })
    }
  })

  it.each([
    [{ scope: 'cybond.read' }, 'invalid_scope'],
    [{ scope: 'app:use cybond.read' }, 'invalid_scope'],
    [{ scope: 'blocker:read' }, 'invalid_scope'],
    [{ resource: MCP_RESOURCE }, 'invalid_target'],
    [{ resource: BLOCKER_RESOURCE }, 'invalid_target'],
    [{ client_id: CLIENT }, 'invalid_grant'],
    [{ client_id: EXTENSION_CLIENT_ID }, 'invalid_grant'],
  ])('cannot cross to another client’s access on refresh: %j', async (change, error) => {
    await expectError(
      await token({ ...APP_REFRESH_GRANT, ...change } as Record<string, string>),
      error,
    )
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it.each([
    ['an MCP client', CLIENT, REDIRECT, MCP_RESOURCE, 'cybond.read'],
    [
      'the extension',
      EXTENSION_CLIENT_ID,
      EXTENSION_REDIRECT_URI,
      BLOCKER_RESOURCE,
      'blocker:read',
    ],
  ] as const)('%s still needs a plan, for a code and for a refresh', async (...row) => {
    const [, clientId, redirectUri, resource, scope] = row
    const own = { clientId, resource, scopes: [scope], plan: null }
    store.findCode.mockResolvedValue({ ...CODE, ...own, redirectUri })
    store.findRefreshToken.mockResolvedValue({ ...REFRESH, ...own })
    const asClient = { client_id: clientId, redirect_uri: redirectUri }
    const issued = await token({ ...CODE_GRANT, ...asClient })
    const renewed = await token({ ...REFRESH_GRANT, client_id: clientId })
    for (const answer of [issued, renewed]) {
      expect(answer.status).toBe(400)
      expect(await answer.text()).toMatch(/plan/i)
    }
    expect(store.redeemCode).not.toHaveBeenCalled()
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })
})
