// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The token service orders the store's one-statement calls (store.test.ts
// pins each statement; tests/integration/oauth-store.pg.test.ts runs both on
// Postgres). Here the store is a fake, so each case reads which statements a
// request reaches and which it must not.

const store = vi.hoisted(() => ({
  insertCode: vi.fn(),
  findCode: vi.fn(),
  spendCode: vi.fn(),
  redeemCode: vi.fn(),
  revokeCodeFamily: vi.fn(),
  findRefreshToken: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeReusedFamily: vi.fn(),
  revokeFamily: vi.fn(),
  findAccessToken: vi.fn(),
}))
const log = vi.hoisted(() => ({ warn: vi.fn() }))

vi.mock('./store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store')>()),
  ...store,
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: log }))

import type { CodeRecord, RefreshRecord } from './store'
import { BLOCKER_SCOPE } from './config'
import { ACCESS_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX, hashSecret } from './crypto'
import {
  exchangeCode,
  issueAuthorizationCode,
  refreshTokens,
  revokeToken,
  verifyAccessToken,
  verifyClientToken,
} from './tokens'

const USER = '0d000000-0000-4000-8000-00000000000d'
const GRANT = '1a000000-0000-4000-8000-00000000001a'
const CLIENT = 'dcr_service-client'
const REDIRECT = 'https://client.example.test/cb'
const RESOURCE = 'https://cybond.example.test/api/mcp'
// RFC 7636 appendix B.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

const CODE: CodeRecord = {
  grantId: GRANT,
  userId: USER,
  clientId: CLIENT,
  redirectUri: REDIRECT,
  codeChallenge: CHALLENGE,
  resource: RESOURCE,
  scopes: ['cybond.read', 'cybond.write'],
  used: false,
  expired: false,
  grantLive: true,
  plan: 'pro',
}

const EXCHANGE = {
  code: 'the-code',
  codeVerifier: VERIFIER,
  clientId: CLIENT,
  redirectUri: REDIRECT,
  resource: null,
}

const REFRESH: RefreshRecord = {
  userId: USER,
  grantId: GRANT,
  clientId: CLIENT,
  scopes: ['cybond.read', 'cybond.write'],
  resource: RESOURCE,
  revokedReason: null,
  live: true,
  grantLive: true,
  plan: 'starter',
}

const REFRESH_REQUEST = {
  refreshToken: `${REFRESH_TOKEN_PREFIX}old`,
  clientId: CLIENT,
  scopes: null,
  resource: null,
}

const INVALID_GRANT = { ok: false, error: 'invalid_grant' }

beforeEach(() => {
  vi.clearAllMocks()
  store.findCode.mockResolvedValue(CODE)
  store.spendCode.mockResolvedValue(true)
  store.redeemCode.mockResolvedValue({ spent: true, issued: true })
  store.revokeCodeFamily.mockResolvedValue(0)
  store.findRefreshToken.mockResolvedValue(REFRESH)
  store.rotateRefreshToken.mockResolvedValue(true)
  store.revokeReusedFamily.mockResolvedValue({ userId: USER, grantId: GRANT })
})

describe('issueAuthorizationCode', () => {
  it('stores only the hash of a fresh code, under a fresh family, and answers the code', async () => {
    const code = await issueAuthorizationCode({
      grantId: GRANT,
      clientId: CLIENT,
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      resource: RESOURCE,
      scopes: ['cybond.read'],
    })
    const stored = store.insertCode.mock.calls[0]![0] as { codeHash: string; familyId: string }
    expect(stored.codeHash).toBe(hashSecret(code))
    expect(stored.familyId).toMatch(UUID)
    expect(JSON.stringify(stored)).not.toContain(code)
  })
})

describe('exchangeCode', () => {
  it('issues a prefixed pair, stored only as hashes, with the code scopes', async () => {
    const result = await exchangeCode(EXCHANGE)
    if (!result.ok) throw new Error('expected tokens')
    expect(result.tokens.accessToken.startsWith(ACCESS_TOKEN_PREFIX)).toBe(true)
    expect(result.tokens.refreshToken.startsWith(REFRESH_TOKEN_PREFIX)).toBe(true)
    expect(result.tokens).toMatchObject({ expiresIn: 1800, scopes: CODE.scopes })
    expect(store.findCode).toHaveBeenCalledWith(hashSecret('the-code'))
    const [codeHash, pair] = store.redeemCode.mock.calls[0]!
    expect(codeHash).toBe(hashSecret('the-code'))
    expect(pair).toEqual({
      accessId: expect.stringMatching(UUID),
      accessHash: hashSecret(result.tokens.accessToken),
      refreshId: expect.stringMatching(UUID),
      refreshHash: hashSecret(result.tokens.refreshToken),
    })
    expect(store.spendCode).not.toHaveBeenCalled()
  })

  it('accepts a resource equal to the code one', async () => {
    expect((await exchangeCode({ ...EXCHANGE, resource: RESOURCE })).ok).toBe(true)
  })

  it('refuses an unknown or expired code without a write', async () => {
    store.findCode.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...CODE, expired: true })
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.spendCode).not.toHaveBeenCalled()
    expect(store.redeemCode).not.toHaveBeenCalled()
    expect(store.revokeCodeFamily).not.toHaveBeenCalled()
  })

  it('treats a spent code as a replay even after it expired: the family is revoked', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, used: true, expired: true })
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.revokeCodeFamily).toHaveBeenCalledWith(hashSecret('the-code'))
    expect(store.spendCode).not.toHaveBeenCalled()
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it('revokes the family of a used code and logs the replay', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, used: true })
    store.revokeCodeFamily.mockResolvedValueOnce(2)
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.revokeCodeFamily).toHaveBeenCalledWith(hashSecret('the-code'))
    expect(log.warn).toHaveBeenCalledWith(
      { userId: USER, grantId: GRANT, event: 'code_replay', revoked: 2 },
      expect.any(String),
    )
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it.each([
    ['a wrong verifier', { codeVerifier: 'x'.repeat(43) }],
    ['another client', { clientId: 'dcr_other' }],
    ['another redirect URI', { redirectUri: `${REDIRECT}/x` }],
    ['another resource', { resource: 'https://elsewhere.example.test/api/mcp' }],
  ])('spends the code and issues nothing for %s', async (_name, change) => {
    expect(await exchangeCode({ ...EXCHANGE, ...change })).toEqual(INVALID_GRANT)
    expect(store.spendCode).toHaveBeenCalledWith(hashSecret('the-code'))
    expect(store.redeemCode).not.toHaveBeenCalled()
    expect(store.revokeCodeFamily).not.toHaveBeenCalled()
  })

  it('spends the code of a revoked grant and issues nothing', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, grantLive: false, plan: null })
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.spendCode).toHaveBeenCalled()
  })

  it('answers plan_inactive for a lapsed plan, spends the code and issues nothing', async () => {
    store.findCode.mockResolvedValueOnce({ ...CODE, plan: null })
    expect(await exchangeCode(EXCHANGE)).toEqual({ ok: false, error: 'plan_inactive' })
    expect(store.spendCode).toHaveBeenCalled()
    expect(store.redeemCode).not.toHaveBeenCalled()
  })

  it('treats a refused exchange that finds the code already spent as a replay', async () => {
    store.spendCode.mockResolvedValueOnce(false)
    expect(await exchangeCode({ ...EXCHANGE, clientId: 'dcr_other' })).toEqual(INVALID_GRANT)
    expect(store.revokeCodeFamily).toHaveBeenCalledWith(hashSecret('the-code'))
  })

  it('treats a lost redeem race as a replay: the family the winner got is revoked', async () => {
    store.redeemCode.mockResolvedValueOnce({ spent: false, issued: false })
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.revokeCodeFamily).toHaveBeenCalledWith(hashSecret('the-code'))
  })

  it('answers invalid_grant when the code was spent but the grant was revoked meanwhile', async () => {
    store.redeemCode.mockResolvedValueOnce({ spent: true, issued: false })
    expect(await exchangeCode(EXCHANGE)).toEqual(INVALID_GRANT)
    expect(store.revokeCodeFamily).not.toHaveBeenCalled()
  })
})

describe('refreshTokens', () => {
  it('rotates into a new pair with the same scopes', async () => {
    const result = await refreshTokens(REFRESH_REQUEST)
    if (!result.ok) throw new Error('expected tokens')
    expect(result.tokens.scopes).toEqual(REFRESH.scopes)
    const input = store.rotateRefreshToken.mock.calls[0]![0] as {
      tokenHash: string
      clientId: string
      scopes: readonly string[]
      pair: { accessHash: string; refreshHash: string }
    }
    expect(input.tokenHash).toBe(hashSecret(REFRESH_REQUEST.refreshToken))
    expect(input.clientId).toBe(CLIENT)
    expect(input.pair.accessHash).toBe(hashSecret(result.tokens.accessToken))
    expect(input.pair.refreshHash).toBe(hashSecret(result.tokens.refreshToken))
    expect(input.pair.accessHash).toMatch(SHA256_HEX)
  })

  it('narrows scopes on request and accepts the token resource', async () => {
    const result = await refreshTokens({
      ...REFRESH_REQUEST,
      scopes: ['cybond.read'],
      resource: RESOURCE,
    })
    expect(result.ok && result.tokens.scopes).toEqual(['cybond.read'])
  })

  it('refuses scope widening without spending the token', async () => {
    const result = await refreshTokens({
      ...REFRESH_REQUEST,
      scopes: ['cybond.read', 'cybond.checkins'],
    })
    expect(result).toEqual({ ok: false, error: 'invalid_scope' })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('refuses another resource without spending the token', async () => {
    const result = await refreshTokens({ ...REFRESH_REQUEST, resource: 'https://x.test/api/mcp' })
    expect(result).toEqual({ ok: false, error: 'invalid_target' })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown token', null],
    ['another client', { ...REFRESH, clientId: 'dcr_other' }],
    ['a revoked or expired token', { ...REFRESH, live: false, revokedReason: 'client_revoked' }],
    ['a revoked grant', { ...REFRESH, grantLive: false }],
  ])('refuses %s without spending anything', async (_name, row) => {
    store.findRefreshToken.mockResolvedValueOnce(row)
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual(INVALID_GRANT)
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
    expect(store.revokeReusedFamily).not.toHaveBeenCalled()
  })

  it('answers plan_inactive for a lapsed plan without spending the token', async () => {
    store.findRefreshToken.mockResolvedValueOnce({ ...REFRESH, plan: null })
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual({ ok: false, error: 'plan_inactive' })
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('revokes the family on reuse of a rotated token and logs who, never the token', async () => {
    store.findRefreshToken.mockResolvedValueOnce({
      ...REFRESH,
      live: false,
      revokedReason: 'rotated',
    })
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual(INVALID_GRANT)
    expect(store.revokeReusedFamily).toHaveBeenCalledWith(hashSecret(REFRESH_REQUEST.refreshToken))
    expect(log.warn).toHaveBeenCalledWith(
      { userId: USER, grantId: GRANT, event: 'refresh_reuse' },
      expect.any(String),
    )
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(REFRESH_REQUEST.refreshToken)
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('revokes the family on reuse of a rotated token even when another client presents it', async () => {
    store.findRefreshToken.mockResolvedValueOnce({
      ...REFRESH,
      clientId: 'dcr_someone-else',
      live: false,
      revokedReason: 'rotated',
    })
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual(INVALID_GRANT)
    expect(store.revokeReusedFamily).toHaveBeenCalledWith(hashSecret(REFRESH_REQUEST.refreshToken))
    expect(store.rotateRefreshToken).not.toHaveBeenCalled()
  })

  it('treats a lost rotation race as reuse', async () => {
    store.rotateRefreshToken.mockResolvedValueOnce(false)
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual(INVALID_GRANT)
    expect(store.revokeReusedFamily).toHaveBeenCalled()
  })

  it('logs nothing when a failed rotation finds no rotated token', async () => {
    store.rotateRefreshToken.mockResolvedValueOnce(false)
    store.revokeReusedFamily.mockResolvedValueOnce(null)
    expect(await refreshTokens(REFRESH_REQUEST)).toEqual(INVALID_GRANT)
    expect(log.warn).not.toHaveBeenCalled()
  })
})

describe('revokeToken', () => {
  it('revokes by hash, bound to the client, and answers nothing either way', async () => {
    store.revokeFamily.mockResolvedValueOnce(0)
    await expect(revokeToken('cyb_at_x', CLIENT)).resolves.toBeUndefined()
    expect(store.revokeFamily).toHaveBeenCalledWith(hashSecret('cyb_at_x'), CLIENT)
  })
})

describe('verifyAccessToken', () => {
  it('looks up an access token by hash for the resource', async () => {
    const record = { userId: USER }
    store.findAccessToken.mockResolvedValueOnce(record)
    const token = `${ACCESS_TOKEN_PREFIX}abc`
    expect(await verifyAccessToken(token, RESOURCE)).toBe(record)
    expect(store.findAccessToken).toHaveBeenCalledWith(hashSecret(token), RESOURCE)
  })

  it('refuses anything that is not an access token without a query', async () => {
    expect(await verifyAccessToken(`${REFRESH_TOKEN_PREFIX}abc`, RESOURCE)).toBeNull()
    expect(await verifyAccessToken('an-authjs-session-token', RESOURCE)).toBeNull()
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })
})

describe('verifyClientToken', () => {
  const ACCESS = { clientId: 'app-1', resource: RESOURCE, scope: BLOCKER_SCOPE } as const
  const RECORD = { userId: USER, clientId: 'app-1', scopes: [BLOCKER_SCOPE] }
  const TOKEN = `${ACCESS_TOKEN_PREFIX}abc`

  it('answers a token of the client with its one scope, for the resource', async () => {
    store.findAccessToken.mockResolvedValueOnce(RECORD)
    expect(await verifyClientToken(TOKEN, ACCESS)).toBe(RECORD)
    expect(store.findAccessToken).toHaveBeenCalledWith(hashSecret(TOKEN), RESOURCE)
  })

  it.each([
    ['another client', { clientId: 'app-2' }],
    ['no scope', { scopes: [] }],
    ['another scope', { scopes: ['cybond.read'] }],
    ['its scope and another', { scopes: [BLOCKER_SCOPE, 'cybond.read'] }],
  ])('refuses a token with %s', async (_name, changes) => {
    store.findAccessToken.mockResolvedValueOnce({ ...RECORD, ...changes })
    expect(await verifyClientToken(TOKEN, ACCESS)).toBeNull()
  })

  it('refuses a token no live grant holds', async () => {
    store.findAccessToken.mockResolvedValueOnce(null)
    expect(await verifyClientToken(TOKEN, ACCESS)).toBeNull()
  })
})
