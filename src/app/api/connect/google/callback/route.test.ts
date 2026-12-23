// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  stillSignedIn: vi.fn(),
  deleteConnection: vi.fn(),
  revokeAtGoogle: vi.fn(),
  checkRateLimit: vi.fn(),
  exchange: vi.fn(),
  returnGrant: vi.fn(),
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
vi.mock('@/server/connections/google-revoke', () => ({
  returnGrant: mocks.returnGrant,
  revokeAtGoogle: mocks.revokeAtGoogle,
}))
vi.mock('@/server/connections/store', () => ({
  deleteGoogleConnection: mocks.deleteConnection,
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

const CLEARED = new RegExp(`^${COOKIE}=;.*Max-Age=0`)

function expectRefused(response: Response, reason: string): void {
  expect(response.status).toBe(303)
  expect(response.headers.get('location')).toBe(`${ORIGIN}/settings?connect=${reason}#integrations`)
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
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.exchange).toHaveBeenCalledWith({
      code: 'the-code',
      ticket: expect.objectContaining({ verifier: ticket.verifier }),
      now: expect.any(Date),
    })
    expect(mocks.saveConnection).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      provider: 'google',
      ...grant,
    })
    expect(mocks.returnGrant).not.toHaveBeenCalled()
  })

  it('keeps nothing when the person was signed out while Google was asked', async () => {
    mocks.stillSignedIn.mockResolvedValue(false)
    mocks.deleteConnection.mockResolvedValue({ tokens: ['rt'], unknown: false })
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
  ])('refuses as expired, and leaves the cookie, when %s', async (_case, answer: Answer) => {
    const response = await call({ ...answer, query: { code: 'c', ...answer.query } })
    expectRefused(response, 'expired')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', { error: 'access_denied' }],
    ['failed', { error: 'server_error' }],
    ['failed', {}],
  ])('says %s for an answer with no code: %j', async (reason, query) => {
    const response = await call({ ticket: newTicket(), query })
    expectRefused(response, reason)
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('finishes the newest of two connects, whichever answer comes first', async () => {
    const older = newTicket()
    const newer = newTicket()
    // Both tabs share one cookie, and the second connect wrote it last.
    const first = await call({ ticket: newer, query: { state: older.state, code: 'older' } })
    expectRefused(first, 'expired')
    expect(first.headers.get('set-cookie')).toBeNull()
    const second = await call({ ticket: newer, query: { code: 'newer' } })
    expect(second.headers.get('location')).toBe(`${ORIGIN}/calendar?view=day`)
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'newer' }),
    )
  })

  it('is rate limited, and leaves the connect open', async () => {
    mocks.checkRateLimit.mockResolvedValue('limited')
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expectRefused(response, 'failed')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  it('passes on why the exchange was refused', async () => {
    mocks.exchange.mockResolvedValue({ refused: 'expired' })
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expectRefused(response, 'expired')
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).not.toHaveBeenCalled()
  })

  it('hands back a grant without the calendar', async () => {
    const unwanted = { providerAccountId: 'google-2', token: 'rt-2' }
    mocks.exchange.mockResolvedValue({ refused: 'no-access', unwanted })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'no-access')
    expect(mocks.returnGrant).toHaveBeenCalledExactlyOnceWith('user-1', unwanted)
  })

  it('refuses another account than the one connected, and hands its grant back', async () => {
    mocks.saveConnection.mockResolvedValue(false)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=other-account#integrations`,
    )
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).toHaveBeenCalledExactlyOnceWith('user-1', {
      providerAccountId: 'google-1',
      token: 'rt',
    })
  })
})
