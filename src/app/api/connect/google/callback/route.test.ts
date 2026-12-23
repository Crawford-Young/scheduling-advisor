// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  stillSignedIn: vi.fn(),
  deleteConnection: vi.fn(),
  revokeAtGoogle: vi.fn(),
  checkRateLimit: vi.fn(),
  exchange: vi.fn(),
  getConnection: vi.fn(),
  saveConnection: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
    NEXT_PUBLIC_APP_URL: 'https://app.example.test',
  },
}))
vi.mock('@/auth', () => ({ auth: mocks.auth, stillSignedIn: mocks.stillSignedIn }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock('@/server/connections/google-oauth', () => ({ exchangeGoogleCode: mocks.exchange }))
vi.mock('@/server/connections/forget', () => ({ revokeAtGoogle: mocks.revokeAtGoogle }))
vi.mock('@/server/connections/store', () => ({
  deleteGoogleConnection: mocks.deleteConnection,
  getConnection: mocks.getConnection,
  saveConnection: mocks.saveConnection,
}))

import { NextRequest } from 'next/server'
import {
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import { GET } from './route'

const ORIGIN = 'https://app.example.test'
const COOKIE = connectCookieName('google')
const KEY = connectKey('a-test-secret-of-at-least-32-characters', 'google')
const grant = {
  providerAccountId: 'google-1',
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAt: new Date('2027-01-04T13:00:00Z'),
  scopes: 'openid',
}
const newTicket = (userId = 'user-1') =>
  newConnectTicket({
    userId,
    returnTo: '/calendar?view=day',
    nowSeconds: Math.floor(Date.now() / 1000),
  })

interface Answer {
  readonly ticket?: ReturnType<typeof newTicket>
  readonly query?: Readonly<Record<string, string>>
}

function call({ ticket, query = {} }: Answer): Promise<Response> {
  const search = new URLSearchParams({ ...(ticket && { state: ticket.state }), ...query })
  return GET(
    new NextRequest(`${ORIGIN}/api/connect/google/callback?${search.toString()}`, {
      headers: ticket ? { cookie: `${COOKIE}=${sealConnect(ticket, 'google', KEY)}` } : {},
    }),
  )
}

function expectRefused(response: Response, reason: string): void {
  expect(response.status).toBe(303)
  expect(response.headers.get('location')).toBe(`${ORIGIN}/settings?connect=${reason}#integrations`)
  expect(response.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0`))
  expect(mocks.saveConnection).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.auth.mockResolvedValue({ user: { id: 'user-1' } })
  mocks.checkRateLimit.mockResolvedValue('ok')
  mocks.exchange.mockResolvedValue({ grant })
  mocks.saveConnection.mockResolvedValue(true)
  mocks.stillSignedIn.mockResolvedValue(true)
})

describe('GET /api/connect/google/callback', () => {
  it('stores the grant for the signed-in person and returns where they started', async () => {
    const ticket = newTicket()
    const response = await call({ ticket, query: { code: 'the-code' } })
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(`${ORIGIN}/calendar?view=day`)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0`))
    expect(mocks.exchange).toHaveBeenCalledWith({
      code: 'the-code',
      ticket: expect.objectContaining({ verifier: ticket.verifier }),
      now: expect.any(Date),
    })
    expect(mocks.saveConnection).toHaveBeenCalledWith(
      { userId: 'user-1', provider: 'google', ...grant },
      { replaceAccount: false },
    )
  })

  it('reads the connection first, so one still in the sign-in row counts', async () => {
    await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(mocks.getConnection).toHaveBeenCalledWith('user-1', 'google')
    expect(mocks.getConnection.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.saveConnection.mock.invocationCallOrder[0]!,
    )
  })

  it('keeps nothing when the person was signed out while Google was asked', async () => {
    mocks.stillSignedIn.mockResolvedValue(false)
    mocks.deleteConnection.mockResolvedValue(['rt'])
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(401)
    expect(mocks.stillSignedIn.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mocks.saveConnection.mock.invocationCallOrder[0]!,
    )
    expect(mocks.deleteConnection).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(mocks.revokeAtGoogle).toHaveBeenCalledExactlyOnceWith('user-1', 'rt')
  })

  it('refuses a signed-out caller before anything else', async () => {
    mocks.auth.mockResolvedValue(null)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(401)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it.each([
    ['there is no cookie', {}],
    ['the cookie is another person’s', { ticket: newTicket('user-2') }],
    ['the state is not the cookie’s', { ticket: newTicket(), query: { state: 'forged' } }],
  ])('refuses as expired when %s', async (_case, answer: Answer) => {
    const response = await call({ ...answer, query: { code: 'c', ...answer.query } })
    expectRefused(response, 'expired')
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', { error: 'access_denied' }],
    ['failed', { error: 'server_error' }],
    ['failed', {}],
  ])('says %s for an answer with no code: %j', async (reason, query) => {
    expectRefused(await call({ ticket: newTicket(), query }), reason)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('is rate limited', async () => {
    mocks.checkRateLimit.mockResolvedValue('limited')
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'failed')
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('passes on why the exchange was refused', async () => {
    mocks.exchange.mockResolvedValue({ refused: 'no-access' })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'no-access')
  })

  it('refuses another account than the one connected', async () => {
    mocks.saveConnection.mockResolvedValue(false)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=other-account#integrations`,
    )
  })
})
