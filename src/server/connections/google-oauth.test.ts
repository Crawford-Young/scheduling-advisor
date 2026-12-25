import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockEnv = vi.hoisted(() => ({
  AUTH_GOOGLE_ID: 'client-id',
  AUTH_GOOGLE_SECRET: 'client-secret',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
}))
vi.mock('@/env', () => ({ env: mockEnv }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))

import { createHash } from 'node:crypto'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { newConnectTicket } from './connect-cookie'
import {
  exchangeGoogleCode,
  googleConnectUrl,
  googleRedirectUri,
  isGrantLive,
} from './google-oauth'

const REDIRECT_URI = 'https://app.example.test/api/connect/google/callback'
const NOW = new Date('2027-01-04T12:00:00Z')
const NOW_SECONDS = NOW.getTime() / 1000
const HOUR_SECONDS = 3600
const ticket = newConnectTicket({
  userId: 'user-1',
  returnTo: '/settings',
  nowSeconds: NOW_SECONDS,
})
const args = { code: 'the-code', ticket, now: NOW }

const claims = {
  aud: 'client-id',
  iss: 'https://accounts.google.com',
  exp: NOW_SECONDS + HOUR_SECONDS,
  nonce: ticket.nonce,
  sub: 'google-1',
}
const idToken = (change: object = {}): string =>
  `h.${Buffer.from(JSON.stringify({ ...claims, ...change })).toString('base64url')}.s`
const answer = {
  access_token: 'the-access-token',
  refresh_token: 'the-refresh-token',
  expires_in: HOUR_SECONDS,
  scope: CALENDAR_CONNECT_SCOPE,
  id_token: idToken(),
}

const send = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', send)
  send.mockResolvedValue(Response.json(answer))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// Has to match an authorized redirect URI of the Google OAuth client, character for character.
describe('googleRedirectUri', () => {
  afterEach(() => {
    mockEnv.NEXT_PUBLIC_APP_URL = 'https://app.example.test'
  })

  it.each([
    ['https://app.example.test', REDIRECT_URI],
    ['https://app.example.test/', REDIRECT_URI],
    ['https://app.example.test/some/path?x=1', REDIRECT_URI],
    ['http://localhost:3000', 'http://localhost:3000/api/connect/google/callback'],
    // Production.
    [
      'https://cybond.crawfordyoung.dev',
      'https://cybond.crawfordyoung.dev/api/connect/google/callback',
    ],
  ])('is the callback on the origin of %s, and what Google is sent', (appUrl, expected) => {
    mockEnv.NEXT_PUBLIC_APP_URL = appUrl
    expect(googleRedirectUri()).toBe(expected)
    const sent = new URL(googleConnectUrl(ticket, CALENDAR_CONNECT_SCOPE))
    expect(sent.searchParams.get('redirect_uri')).toBe(expected)
  })
})

describe('googleConnectUrl', () => {
  it('asks for offline access with PKCE, a state and a nonce', () => {
    const url = new URL(googleConnectUrl(ticket, CALENDAR_CONNECT_SCOPE))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-id',
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      scope: CALENDAR_CONNECT_SCOPE,
      state: ticket.state,
      nonce: ticket.nonce,
      code_challenge: createHash('sha256').update(ticket.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'select_account consent',
      include_granted_scopes: 'true',
    })
  })

  it('goes to the fake Google only when the test-only root is set', () => {
    vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
    expect(googleConnectUrl(ticket, CALENDAR_CONNECT_SCOPE)).toMatch(
      /^http:\/\/127\.0\.0\.1:4794\/authorize\?/,
    )
  })
})

describe('exchangeGoogleCode', () => {
  it('trades the code for a grant, with every secret in the POST body', async () => {
    expect(await exchangeGoogleCode(args)).toEqual({
      grant: {
        providerAccountId: 'google-1',
        accessToken: 'the-access-token',
        refreshToken: 'the-refresh-token',
        expiresAt: new Date('2027-01-04T13:00:00Z'),
        scopes: CALENDAR_CONNECT_SCOPE,
      },
    })
    const [url, init] = send.mock.calls[0]!
    expect(url).toBe('https://oauth2.googleapis.com/token')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' })
    expect(Object.fromEntries(new URLSearchParams(init!.body as string))).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      code_verifier: ticket.verifier,
      redirect_uri: REDIRECT_URI,
      client_id: 'client-id',
      client_secret: 'client-secret',
    })
  })

  it('takes the other spelling of the issuer Google documents', async () => {
    const id_token = idToken({ iss: 'accounts.google.com' })
    send.mockResolvedValue(Response.json({ ...answer, id_token }))
    expect(await exchangeGoogleCode(args)).toHaveProperty('grant')
  })

  it.each([
    [
      'the calendar was left unticked',
      { scope: 'openid email profile' },
      { providerAccountId: 'google-1', tokens: [{ token: 'the-refresh-token' }] },
    ],
    [
      'there is no refresh token',
      { refresh_token: undefined },
      { providerAccountId: 'google-1', tokens: [{ token: 'the-access-token' }] },
    ],
  ])('refuses with no-access when %s', async (_case, change, unwanted) => {
    send.mockResolvedValue(Response.json({ ...answer, ...change }))
    expect(await exchangeGoogleCode(args)).toEqual({
      refused: 'no-access',
      unwanted,
    })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('refuses a spent code as expired', async () => {
    send.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    expect(await exchangeGoogleCode(args)).toEqual({ refused: 'expired' })
  })

  it.each([
    ['another app', { aud: 'someone-else' }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['another connect', { nonce: 'another' }],
    ['the past', { exp: NOW_SECONDS }],
    ['nobody', { sub: '' }],
  ])('refuses an ID token for %s', async (_case, change) => {
    send.mockResolvedValue(Response.json({ ...answer, id_token: idToken(change) }))
    expect(await exchangeGoogleCode(args)).toEqual({ refused: 'failed', mayRemain: true })
    expect(logger.error).toHaveBeenCalledWith(
      { fault: 'id-token', httpStatus: 200 },
      'Google Calendar connect failed',
    )
  })

  it.each([
    ['network', undefined, () => Promise.reject(new Error('the-code leaked'))],
    [
      'http',
      401,
      () => Promise.resolve(Response.json({ error: 'invalid_client' }, { status: 401 })),
    ],
    ['http', 502, () => Promise.resolve(new Response('<html>', { status: 502 }))],
    ['malformed', 200, () => Promise.resolve(Response.json({ access_token: 'the-access-token' }))],
  ])('fails on a %s fault (%s), logging no secret', async (fault, httpStatus, respond) => {
    send.mockImplementation(respond)
    const mayRemain = fault === 'malformed' ? { mayRemain: true } : {}
    expect(await exchangeGoogleCode(args)).toEqual({ refused: 'failed', ...mayRemain })
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [{ fault, httpStatus }, 'Google Calendar connect failed'],
    ])
  })
})

describe('isGrantLive', () => {
  it('asks for a refresh, the token in the POST body, and is true when Google gives one', async () => {
    expect(await isGrantLive('a-refresh-token')).toBe(true)
    const request = new Request(...send.mock.lastCall!)
    expect(request.url).not.toContain('a-refresh-token')
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'a-refresh-token',
    })
  })

  it('is false once Google has ended the grant', async () => {
    send.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    expect(await isGrantLive('a-refresh-token')).toBe(false)
  })

  it.each([
    ['fails', () => send.mockResolvedValue(new Response('<html>', { status: 503 })), /503/],
    ['does not answer', () => send.mockRejectedValue(new Error('a-refresh-token')), /no answer/],
  ])('throws, without the token, when Google %s', async (_case, given, message) => {
    given()
    const error: unknown = await isGrantLive('a-refresh-token').catch((e: unknown) => e)
    expect(String(error)).toMatch(message)
    expect(String(error)).not.toContain('a-refresh-token')
  })
})
