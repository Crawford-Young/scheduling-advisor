// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  checkRateLimit: vi.fn(),
  credentials: vi.fn(),
  exchange: vi.fn(),
  saveConnection: vi.fn(),
  logError: vi.fn(),
  reportError: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
    NEXT_PUBLIC_APP_URL: 'https://app.example.test',
  },
}))
vi.mock('@/auth', () => ({ auth: mocks.auth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { error: mocks.logError } }))
vi.mock('@/lib/report-error', () => ({ reportError: mocks.reportError }))
vi.mock('@/server/outlook/config', () => ({
  OUTLOOK_SCOPES: ['openid', 'email', 'offline_access', 'Calendars.Read'],
  outlookCredentials: mocks.credentials,
}))
vi.mock('@/server/outlook/oauth', async (importOriginal) => ({
  connectRefusalOf: (await importOriginal<typeof OAuth>()).connectRefusalOf,
  exchangeCode: mocks.exchange,
}))
vi.mock('@/server/connections/store', () => ({ saveConnection: mocks.saveConnection }))

import { NextRequest } from 'next/server'
import { OutlookError } from '@/lib/outlook-error'
import {
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import type * as OAuth from '@/server/outlook/oauth'
import { GET } from './route'

const ORIGIN = 'https://app.example.test'
const COOKIE = connectCookieName('outlook')
const SECRET = 'a-test-secret-of-at-least-32-characters'
const KEY = connectKey(SECRET, 'outlook')
const credentials = { clientId: 'client', clientSecret: 'secret' }
const tokens = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: new Date('2027-01-04T13:00:00Z'),
}
const newTicket = (userId = 'user-1') =>
  newConnectTicket({
    userId,
    returnTo: '/calendar?view=day',
    nowSeconds: Math.floor(Date.now() / 1000),
  })

interface Answer {
  readonly ticket?: ReturnType<typeof newTicket>
  readonly cookie?: string
  readonly query?: Readonly<Record<string, string>>
}

function call({
  ticket,
  cookie = ticket && sealConnect(ticket, 'outlook', KEY),
  query = {},
}: Answer): Promise<Response> {
  const search = new URLSearchParams({ ...(ticket && { state: ticket.state }), ...query })
  return GET(
    new NextRequest(`${ORIGIN}/api/connect/outlook/callback?${search.toString()}`, {
      headers: cookie ? { cookie: `${COOKIE}=${cookie}` } : {},
    }),
  )
}

function expectCleared(response: Response): void {
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0`))
}

/** An answer that matched no cookie: it may be a newer connect's, still open in another tab. */
function expectCookieKept(response: Response): void {
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('set-cookie')).toBeNull()
}

function expectRefused(
  response: Response,
  reason: string,
  expectCookie: (response: Response) => void = expectCleared,
): void {
  expect(response.status).toBe(303)
  expect(response.headers.get('location')).toBe(
    `${ORIGIN}/settings?connect=outlook-${reason}#integrations`,
  )
  expectCookie(response)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.auth.mockResolvedValue({ user: { id: 'user-1' } })
  mocks.checkRateLimit.mockResolvedValue('ok')
  mocks.credentials.mockReturnValue(credentials)
  mocks.exchange.mockResolvedValue({ kind: 'connected', account: { id: 'ms-1' }, tokens })
  mocks.saveConnection.mockResolvedValue(true)
})

describe('GET /api/connect/outlook/callback', () => {
  it('stores the connection for the signed-in person and returns where they started', async () => {
    const ticket = newTicket()
    const response = await call({ ticket, query: { code: 'the-code' } })
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/calendar?view=day`)
    expectCleared(response)
    expect(mocks.exchange).toHaveBeenCalledWith({
      credentials,
      code: 'the-code',
      ticket: expect.objectContaining({ verifier: ticket.verifier, nonce: ticket.nonce }),
      now: expect.any(Date),
    })
    expect(mocks.saveConnection).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      provider: 'outlook',
      providerAccountId: 'ms-1',
      ...tokens,
      scopes: 'openid email offline_access Calendars.Read',
    })
  })

  it('refuses a signed-out caller before anything else', async () => {
    mocks.auth.mockResolvedValue(null)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(401)
    expectCookieKept(response)
    expect(mocks.checkRateLimit).not.toHaveBeenCalled()
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('is not there while Outlook is off', async () => {
    mocks.credentials.mockReturnValue(null)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(404)
    expectCookieKept(response)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it.each([
    ['there is no cookie', {}],
    ['the cookie is another person’s', { ticket: newTicket('user-2') }],
    ['the state is not the cookie’s', { ticket: newTicket(), query: { state: 'forged' } }],
    [
      'the cookie was sealed for Google',
      (() => {
        const ticket = newTicket()
        return { ticket, cookie: sealConnect(ticket, 'google', connectKey(SECRET, 'google')) }
      })(),
    ],
  ])('refuses as expired when %s', async (_case, answer: Answer) => {
    const response = await call({ ...answer, query: { code: 'c', ...answer.query } })
    expectRefused(response, 'expired', expectCookieKept)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', { error: 'access_denied' }],
    ['admin-approval', { error: 'access_denied', error_description: 'AADSTS90094: approval' }],
    ['failed', { error: 'server_error' }],
    ['failed', {}],
  ])('says %s for an answer with no code: %j', async (reason, query) => {
    expectRefused(await call({ ticket: newTicket(), query }), reason)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('is rate limited', async () => {
    mocks.checkRateLimit.mockResolvedValue('limited')
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expectRefused(response, 'failed', expectCookieKept)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('passes on why the exchange was refused', async () => {
    mocks.exchange.mockResolvedValue({ kind: 'refused', reason: 'no-access' })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'no-access')
    expect(mocks.saveConnection).not.toHaveBeenCalled()
  })

  it('says failed when Microsoft breaks, logging no word of the code or the answer', async () => {
    mocks.exchange.mockRejectedValue(new OutlookError('token', 'server_error', 503))
    expectRefused(await call({ ticket: newTicket(), query: { code: 'the-code' } }), 'failed')
    expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 'user-1', errorName: 'OutlookError' }),
      'Outlook connect failed',
    )
    expect(JSON.stringify(mocks.logError.mock.calls)).not.toContain('the-code')
    expect(mocks.saveConnection).not.toHaveBeenCalled()
  })

  it.each([
    ['reading the session', mocks.auth, undefined, expectCookieKept],
    ['the save', mocks.saveConnection, 'user-1', expectCleared],
  ])(
    'says failed and reports the error when %s throws, clearing a cookie it matched',
    async (_case, broken, userId, expectCookie) => {
      const error = new Error('no database')
      broken.mockRejectedValue(error)
      const response = await call({ ticket: newTicket(), query: { code: 'the-code' } })
      expectRefused(response, 'failed', expectCookie)
      expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
        { userId, errorName: 'Error' },
        'Outlook connect failed',
      )
      expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(error)
    },
  )

  it('is still not there while Outlook is off when reading the session throws', async () => {
    const error = new Error('no database')
    mocks.credentials.mockReturnValue(null)
    mocks.auth.mockRejectedValue(error)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
    expectCookieKept(response)
    expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(error)
  })

  it('refuses another account than the one connected', async () => {
    mocks.saveConnection.mockResolvedValue(false)
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'other-account')
  })
})
