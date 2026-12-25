// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  checkRateLimit: vi.fn(),
  exchange: vi.fn(),
  getConnection: vi.fn(),
  isGrantLive: vi.fn(),
  lock: vi.fn(),
  logError: vi.fn(),
  release: vi.fn(),
  returnGrant: vi.fn(),
  saveConnection: vi.fn(),
}))
vi.mock('@/env', () => ({
  env: {
    AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
    NEXT_PUBLIC_APP_URL: 'https://app.example.test',
  },
}))
vi.mock('@/auth', () => ({ auth: mocks.auth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock('@/server/connections/google-oauth', () => ({
  exchangeGoogleCode: mocks.exchange,
  isGrantLive: mocks.isGrantLive,
}))
vi.mock('@/server/connections/google-account-lock', () => ({
  GOOGLE_ACCOUNT_LOCK_TTL_MS: 60_000,
  lockGoogleAccount: mocks.lock,
}))
vi.mock('@/server/connections/google-revoke', () => ({ returnGrant: mocks.returnGrant }))
vi.mock('@/server/connections/store', () => ({
  getConnection: mocks.getConnection,
  saveConnection: mocks.saveConnection,
}))
vi.mock('@/lib/logger', () => ({ logger: { error: mocks.logError } }))

import { NextRequest } from 'next/server'
import {
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import { GET, maxDuration } from './route'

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
const newTicket = (userId = 'user-1', returnTo = '/calendar?view=day') =>
  newConnectTicket({
    userId,
    returnTo,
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
  mocks.returnGrant.mockReset()
  mocks.saveConnection.mockResolvedValue(true)
  mocks.isGrantLive.mockResolvedValue(true)
  mocks.lock.mockResolvedValue({ status: 'held', release: mocks.release })
})

afterEach(() => {
  vi.useRealTimers()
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

  it('holds the Google account’s lock from the look at the grant until it is stored', async () => {
    const steps: string[] = []
    const step = (name: string, answer?: unknown) => async () => {
      steps.push(name)
      return answer
    }
    mocks.lock.mockImplementation(step('lock', { status: 'held', release: mocks.release }))
    mocks.isGrantLive.mockImplementation(step('ask', true))
    mocks.saveConnection.mockImplementation(step('save', true))
    mocks.release.mockImplementation(step('release'))
    await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(steps).toEqual(['lock', 'ask', 'save', 'release'])
    expect(mocks.lock).toHaveBeenCalledExactlyOnceWith('google-1')
    expect(mocks.isGrantLive).toHaveBeenCalledExactlyOnceWith('rt')
  })

  it.each([
    [
      'busy',
      'another change to the account is under way',
      () => mocks.lock.mockResolvedValue({ status: 'busy' }),
    ],
    [
      'not-saved',
      'a revoke has just ended the grant',
      () => mocks.isGrantLive.mockResolvedValue(false),
    ],
  ])('stores nothing, and says %s, when %s', async (reason, _case, given) => {
    given()
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), reason)
    expect(mocks.saveConnection).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
  })

  // It could be Redis that failed after another request took the lock to revoke.
  it('stores nothing, and says to try again, when the lock cannot be asked for', async () => {
    mocks.lock.mockResolvedValue({ status: 'unavailable' })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'busy')
    expect(mocks.isGrantLive).not.toHaveBeenCalled()
  })

  it.each([
    ['the wait for the lock', mocks.lock, { status: 'held', release: mocks.release }],
    ['Google’s answer', mocks.isGrantLive, true],
  ])('stores nothing when %s used up half the lock’s life', async (_case, step, answer) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    step.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 30_001)
      return answer
    })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'busy')
    expect(mocks.release).toHaveBeenCalledBefore(mocks.returnGrant)
  })

  it('stores a grant that is just in time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    mocks.isGrantLive.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 30_000)
      return true
    })
    await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(mocks.saveConnection).toHaveBeenCalledOnce()
  })

  it('refuses a signed-out caller before anything else', async () => {
    mocks.auth.mockResolvedValueOnce(null)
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

  it('returns to the section the connect started from', async () => {
    const ticket = newTicket('user-1', '/settings#integrations')
    const response = await call({ ticket, query: { code: 'the-code' } })
    expect(response.headers.get('location')).toBe(`${ORIGIN}/settings#integrations`)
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
    const response = await call({ ticket: newTicket(), query: { error: 'access_denied' } })
    expectRefused(response, 'failed')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mocks.exchange).not.toHaveBeenCalled()
  })

  // They have agreed at Google by then, and nothing here hands that grant back.
  it('says Google may still list Cybond when a rate limited answer carries a code', async () => {
    mocks.checkRateLimit.mockResolvedValue('limited')
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=failed&left=1#integrations`,
    )
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mocks.exchange).not.toHaveBeenCalled()
    expect(mocks.returnGrant).not.toHaveBeenCalled()
  })

  it('says Google may still list Cybond when the exchange left no account to hand back', async () => {
    mocks.exchange.mockResolvedValue({ refused: 'failed', mayRemain: true })
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=failed&left=1#integrations`,
    )
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).not.toHaveBeenCalled()
  })

  // The exchange and the lock's wait run well past a platform's short default.
  it('pins its maxDuration to 60 seconds', () => {
    const SIXTY_SECONDS = 60
    expect(maxDuration).toBe(SIXTY_SECONDS)
  })

  it('passes on why the exchange was refused', async () => {
    mocks.exchange.mockResolvedValue({ refused: 'expired' })
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expectRefused(response, 'expired')
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).not.toHaveBeenCalled()
  })

  it('hands back a grant without the calendar', async () => {
    const unwanted = { providerAccountId: 'google-2', tokens: [{ token: 'rt-2' }] }
    mocks.exchange.mockResolvedValue({ refused: 'no-access', unwanted })
    expectRefused(await call({ ticket: newTicket(), query: { code: 'c' } }), 'no-access')
    expect(mocks.returnGrant).toHaveBeenCalledExactlyOnceWith('user-1', unwanted)
  })

  it.each([
    ['says so when Google may still have it', 'left', '&left=1'],
    ['says nothing of one still in use', 'in-use', ''],
  ])('a refused grant: %s', async (_case, end, left) => {
    mocks.returnGrant.mockResolvedValue(end)
    mocks.saveConnection.mockResolvedValue(false)
    mocks.getConnection.mockResolvedValue({ status: 'active' })
    const kept = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(kept.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=other-account${left}#integrations`,
    )
    const unwanted = { providerAccountId: 'google-2', tokens: [{ token: 'rt-2' }] }
    mocks.exchange.mockResolvedValue({ refused: 'no-access', unwanted })
    const partial = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(partial.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=no-access${left}#integrations`,
    )
  })

  // "Try again in a minute" and "remove it at Google" would work against each other.
  it('never says how to remove a grant that was only too early', async () => {
    mocks.lock.mockResolvedValue({ status: 'busy' })
    mocks.returnGrant.mockResolvedValueOnce('left')
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(`${ORIGIN}/settings?connect=busy#integrations`)
    expect(mocks.returnGrant).toHaveBeenCalledOnce()
  })

  it.each([
    ['one that works', { status: 'active' }, 'other-account'],
    ['one that needs a reconnect', { status: 'reconnect_needed' }, 'other-needs-reconnect'],
    ['one that has gone since', null, 'other-account'],
  ])('refuses another account than %s, and hands its grant back', async (_case, held, reason) => {
    mocks.saveConnection.mockResolvedValue(false)
    mocks.getConnection.mockResolvedValue(held)
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=${reason}#integrations`,
    )
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).toHaveBeenCalledExactlyOnceWith('user-1', {
      providerAccountId: 'google-1',
      tokens: [{ token: 'rt' }],
    })
  })

  it.each([
    [
      'asking Google whether it stands',
      () => mocks.isGrantLive.mockRejectedValue(new Error('down')),
    ],
    ['the save', () => mocks.saveConnection.mockRejectedValue(new Error('down'))],
    [
      'reading what is connected',
      () => {
        mocks.saveConnection.mockResolvedValue(false)
        mocks.getConnection.mockRejectedValue(new Error('down'))
      },
    ],
  ])('says so in Settings, and hands the grant back, when %s fails', async (_case, fail) => {
    fail()
    const response = await call({ ticket: newTicket(), query: { code: 'c' } })
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(
      `${ORIGIN}/settings?connect=not-saved#integrations`,
    )
    expect(response.headers.get('set-cookie')).toMatch(CLEARED)
    expect(mocks.returnGrant).toHaveBeenCalledExactlyOnceWith('user-1', {
      providerAccountId: 'google-1',
      tokens: [{ token: 'rt' }],
    })
    expect(mocks.release).toHaveBeenCalledOnce()
    expect(mocks.logError).toHaveBeenCalledExactlyOnceWith(
      { err: new Error('down'), userId: 'user-1' },
      expect.any(String),
    )
  })
})
