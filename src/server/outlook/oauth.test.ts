// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_APP_URL: 'https://app.example.test' } }))

import { newConnectTicket } from '@/server/connections/connect-cookie'
import { connectRefusalOf, connectUrl, exchangeCode, refreshTokens } from './oauth'

const NOW = new Date('2027-03-01T12:00:00.000Z')
const NOW_SECONDS = NOW.getTime() / 1000
const TID = '11111111-2222-4333-8444-555555555555'
const credentials = { clientId: 'client', clientSecret: 'client-secret' }
const ticket = newConnectTicket({
  userId: 'user-1',
  returnTo: '/settings',
  nowSeconds: NOW_SECONDS,
})
const exchange = { credentials, code: 'the-code', ticket, now: NOW }
const refresh = { credentials, refreshToken: 'old-refresh', now: NOW }
const fetchMock = vi.fn<typeof fetch>()

const CLAIMS = {
  aud: 'client',
  iss: `https://login.microsoftonline.com/${TID}/v2.0`,
  exp: NOW_SECONDS + 60,
  nonce: ticket.nonce,
  sub: 'subject',
  tid: TID,
  email: 'ada@example.test',
}
const jwt = (claims: object): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
const GRANT = {
  access_token: 'new-access',
  refresh_token: 'new-refresh',
  expires_in: 3600,
  scope: 'openid email Calendars.Read',
  id_token: jwt(CLAIMS),
}

function answer(body: unknown, status = 200): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  fetchMock.mockResolvedValueOnce(new Response(text, { status }))
}

beforeEach(() => {
  vi.stubEnv('E2E_MICROSOFT_API_ROOT', '')
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function sentForm(): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(fetchMock.mock.calls[0]![1]!.body as string))
}

describe('connectUrl', () => {
  it('asks for calendar reading only, with state, nonce and an S256 challenge', () => {
    const url = new URL(connectUrl('client', ticket))
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    )
    const { code_challenge: challenge, ...rest } = Object.fromEntries(url.searchParams)
    expect(rest).toEqual({
      client_id: 'client',
      response_type: 'code',
      response_mode: 'query',
      redirect_uri: 'https://app.example.test/api/connect/outlook/callback',
      scope: 'openid email offline_access https://graph.microsoft.com/Calendars.Read',
      state: ticket.state,
      nonce: ticket.nonce,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    })
    expect(challenge).toMatch(/^[\w-]{43}$/)
    expect(url.href).not.toContain(ticket.verifier)
  })
})

describe('connectRefusalOf', () => {
  it.each([
    ['access_denied', 'AADSTS65004: declined', 'cancelled'],
    ['access_denied', null, 'cancelled'],
    ['access_denied', 'AADSTS90094: admin consent', 'admin-approval'],
    ['consent_required', 'AADSTS90095: request sent', 'admin-approval'],
    ['server_error', 'AADSTS900940: another code', 'failed'],
  ] as const)('%s with %s is %s', (error, description, reason) => {
    expect(connectRefusalOf(error, description)).toBe(reason)
  })
})

describe('exchangeCode', () => {
  it('posts every secret in the body and returns the tokens and who connected', async () => {
    answer(GRANT)
    await expect(exchangeCode(exchange)).resolves.toEqual({
      kind: 'connected',
      tokens: {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: new Date('2027-03-01T13:00:00.000Z'),
      },
      account: { id: `${TID}.subject`, email: 'ada@example.test' },
    })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' })
    expect(sentForm()).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      code_verifier: ticket.verifier,
      redirect_uri: 'https://app.example.test/api/connect/outlook/callback',
      client_id: 'client',
      client_secret: 'client-secret',
      scope: 'openid email offline_access https://graph.microsoft.com/Calendars.Read',
    })
  })

  it('reads the full scope name, and an account without an email', async () => {
    const claims = { ...CLAIMS, email: undefined }
    answer({
      ...GRANT,
      scope: 'https://graph.microsoft.com/Calendars.Read',
      id_token: jwt(claims),
    })
    await expect(exchangeCode(exchange)).resolves.toMatchObject({
      kind: 'connected',
      account: { email: null },
    })
  })

  it.each([
    ['the calendar scope', { scope: 'openid Calendars.ReadBasic' }],
    ['a refresh token', { refresh_token: undefined }],
  ])('refuses a grant without %s', async (_, change) => {
    answer({ ...GRANT, ...change })
    await expect(exchangeCode(exchange)).resolves.toEqual({ kind: 'refused', reason: 'no-access' })
  })

  it.each([
    ['another audience', jwt({ ...CLAIMS, aud: 'other' })],
    ['another nonce', jwt({ ...CLAIMS, nonce: 'other' })],
    ['another issuer', jwt({ ...CLAIMS, iss: 'https://evil.example.test' })],
    ['a past expiry', jwt({ ...CLAIMS, exp: NOW_SECONDS })],
    ['a claim missing', jwt({ ...CLAIMS, sub: undefined })],
    ['a body that is not JSON', 'h.!.s'],
    ['too few parts', 'h.s'],
    ['nothing at all', undefined],
  ])('throws on an ID token with %s', async (_, idToken) => {
    answer({ ...GRANT, id_token: idToken })
    await expect(exchangeCode(exchange)).rejects.toMatchObject({
      stage: 'token',
      reason: 'malformed',
    })
  })

  it('names a stale code and an administrator block', async () => {
    answer({ error: 'invalid_grant' }, 400)
    await expect(exchangeCode(exchange)).resolves.toEqual({ kind: 'refused', reason: 'expired' })
    answer({ error: 'invalid_grant', error_description: 'AADSTS90094: admin' }, 400)
    await expect(exchangeCode(exchange)).resolves.toEqual({
      kind: 'refused',
      reason: 'admin-approval',
    })
  })

  it.each(['consent_required', 'interaction_required', 'login_required'])(
    'does not call the code stale on %s',
    async (error) => {
      answer({ error }, 400)
      await expect(exchangeCode(exchange)).resolves.toEqual({ kind: 'refused', reason: 'failed' })
    },
  )

  it('takes a tenant id of any GUID form', async () => {
    const tid = '00000000-0000-0000-c000-0000000000ff'
    const iss = `https://login.microsoftonline.com/${tid}/v2.0`
    answer({ ...GRANT, id_token: jwt({ ...CLAIMS, tid, iss }) })
    await expect(exchangeCode(exchange)).resolves.toMatchObject({ kind: 'connected' })
  })

  it('gives every call a time limit', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    answer(GRANT)
    await exchangeCode(exchange)
    expect(timeout).toHaveBeenCalledExactlyOnceWith(20_000)
    expect(fetchMock.mock.lastCall![1]).toMatchObject({ signal: timeout.mock.results[0]!.value })
    timeout.mockRestore()
  })

  it('throws our own faults with nothing of the request in them', async () => {
    answer({ error: 'invalid_client', error_description: 'client-secret the-code' }, 401)
    const error = await exchangeCode(exchange).catch((e: unknown) => e)
    expect(error).toMatchObject({ stage: 'token', reason: 'invalid_client', httpStatus: 401 })
    expect(JSON.stringify(error) + String(error)).not.toMatch(/client-secret|the-code/)
  })

  it.each([
    ['a success that is not a grant', { ok: true }, 200],
    ['an error page', '<html>', 502],
  ])('throws on %s', async (_, body, status) => {
    answer(body, status)
    await expect(exchangeCode(exchange)).rejects.toMatchObject({
      reason: 'malformed',
      httpStatus: status,
    })
  })

  it('tells a timeout from no answer, and keeps no cause', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('late', 'TimeoutError'))
    await expect(exchangeCode(exchange)).rejects.toMatchObject({ reason: 'timeout' })
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed: the-code'))
    const error = await exchangeCode(exchange).catch((e: unknown) => e)
    expect(error).toMatchObject({ reason: 'network' })
    expect((error as Error).cause).toBeUndefined()
  })
})

describe('refreshTokens', () => {
  it('returns the new refresh token, or the old one when none came', async () => {
    answer(GRANT)
    await expect(refreshTokens(refresh)).resolves.toMatchObject({
      kind: 'refreshed',
      tokens: { accessToken: 'new-access', refreshToken: 'new-refresh' },
    })
    expect(sentForm()).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'old-refresh',
    })
    answer({ ...GRANT, refresh_token: undefined })
    await expect(refreshTokens(refresh)).resolves.toMatchObject({
      tokens: { refreshToken: 'old-refresh' },
    })
  })

  it.each(['invalid_grant', 'interaction_required', 'login_required', 'consent_required'])(
    'asks the person to connect again on %s',
    async (error) => {
      answer({ error }, 400)
      await expect(refreshTokens(refresh)).resolves.toEqual({ kind: 'reconnect' })
    },
  )

  it('asks again when calendar access was taken out of the grant', async () => {
    answer({ ...GRANT, scope: 'openid' })
    await expect(refreshTokens(refresh)).resolves.toEqual({ kind: 'reconnect' })
  })

  it('throws, and disconnects nothing, when the fault is ours or theirs', async () => {
    answer({ error: 'temporarily_unavailable' }, 503)
    await expect(refreshTokens(refresh)).rejects.toMatchObject({
      reason: 'temporarily_unavailable',
      httpStatus: 503,
    })
  })
})
