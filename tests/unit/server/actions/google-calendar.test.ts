import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockEnv = vi.hoisted(() => ({
  TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
  AUTH_GOOGLE_ID: 'client-id',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
}))
vi.mock('@/env', () => ({ env: mockEnv }))
const mockAuth = vi.hoisted(() => vi.fn())
const mockMustConfirm = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: mockAuth }))
const mockLimit = vi.hoisted(() => vi.fn())
const mockDisconnectLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({
  redis: { set: () => Promise.resolve('OK'), eval: () => Promise.resolve(1) },
  ratelimit: { limit: mockLimit },
  googleDisconnectRatelimit: { limit: mockDisconnectLimit },
}))
const mockGetConnection = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn())
vi.mock('@/server/mfa/actor', () => ({ mustConfirm: mockMustConfirm }))
const mockInUse = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/store', () => ({
  getConnection: mockGetConnection,
  deleteGoogleConnection: mockDelete,
  isGoogleCalendarInUse: mockInUse,
  markGoogleAccountEnded: vi.fn(),
}))
const mockSetCookie = vi.hoisted(() => vi.fn())
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ set: mockSetCookie }) }))
const mockRedirect = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ redirect: mockRedirect }))
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)
const mockDisconnectImport = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/manage', () => ({ disconnectImport: mockDisconnectImport }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import {
  connectGoogleCalendar,
  connectGoogleCalendarImport,
  disconnectGoogleCalendar,
} from '@/server/actions/google-calendar'
import { CALENDAR_CONNECT_SCOPE, CALENDAR_IMPORT_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { encryptToken } from '@/lib/token-crypto'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import { revalidatePath } from 'next/cache'

/** What the last connect asked Google for, and what its signed cookie remembers. */
function asked(): { scope: string; userId: string; returnTo: string; verifier: string } {
  const { searchParams } = new URL(mockRedirect.mock.lastCall![0] as string)
  const [, sealed] = mockSetCookie.mock.lastCall! as [string, string]
  const ticket = openConnect(sealed, {
    provider: 'google',
    key: connectKey(mockEnv.AUTH_SECRET, 'google'),
    nowSeconds: Math.floor(Date.now() / 1000),
    userId: 'u1',
    state: searchParams.get('state'),
  })
  return { ...ticket!, scope: searchParams.get('scope')! }
}

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
/** What the store answers for the grants it let go. */
const forgot = (tokens: readonly string[]) =>
  tokens.map((token, i) => ({ providerAccountId: `google-${i}`, token }))
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'

describe('google-calendar actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    mockMustConfirm.mockResolvedValue(false)
    mockLimit.mockResolvedValue({ success: true })
    mockDisconnectLimit.mockResolvedValue({ success: true })
    mockGetConnection.mockResolvedValue(null)
    mockDelete.mockResolvedValue(forgot([]))
    mockFetch.mockResolvedValue({ ok: true })
    mockDisconnectImport.mockResolvedValue(undefined)
  })

  describe('adding a connection needs a recent second step', () => {
    // Next's redirect throws, so nothing after it runs.
    beforeEach(() => {
      mockMustConfirm.mockResolvedValue(true)
      mockRedirect.mockImplementationOnce(() => {
        throw new Error('NEXT_REDIRECT')
      })
    })
    it.each([connectGoogleCalendar, connectGoogleCalendarImport])(
      '%o asks for it first, and starts nothing at Google',
      async (connect) => {
        await expect(connect('/settings?tab=a')).rejects.toThrow('NEXT_REDIRECT')
        expect(mockRedirect.mock.calls).toEqual([
          ['/login/verify?callbackUrl=%2Fsettings%3Ftab%3Da%26confirmed%3D1'],
        ])
        expect(mockSetCookie).not.toHaveBeenCalled()
      },
    )
    it('comes back to the page, without the fragment the way back refuses', async () => {
      await expect(connectGoogleCalendarImport('/settings#import')).rejects.toThrow('NEXT_REDIRECT')
      expect(mockRedirect).toHaveBeenCalledWith(
        '/login/verify?callbackUrl=%2Fsettings%3Fconfirmed%3D1',
      )
    })
  })

  describe('connectGoogleCalendar', () => {
    it('rejects unauthenticated', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendar('/settings')).rejects.toThrow('Unauthorized')
    })
    it('checks auth before the redirect input', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendar(42)).rejects.toThrow('Unauthorized')
    })
    it('requests the owned-calendars events scope, not the broader events scope', async () => {
      await connectGoogleCalendar('/settings')
      expect(asked().scope.split(' ')).toEqual(['openid', 'email', 'profile', OWNED])
    })
    it('sanitizes non-relative redirectTo to /', async () => {
      await connectGoogleCalendar('https://evil.example')
      expect(asked().returnTo).toBe('/')
    })
    it('sanitizes protocol-relative redirectTo to /', async () => {
      await connectGoogleCalendar('//evil.example')
      expect(asked().returnTo).toBe('/')
    })
    it('rate limits', async () => {
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connectGoogleCalendar('/settings')).rejects.toThrow('Too many requests')
    })
    it('fails OPEN when the rate limiter is unreachable: reports it and still connects', async () => {
      mockLimit.mockRejectedValueOnce(new Error('upstash down'))
      const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await connectGoogleCalendar('/settings')
      expect(mockRedirect).toHaveBeenCalledTimes(1)
      expect(reported).toHaveBeenCalledTimes(1)
      reported.mockRestore()
    })
  })

  describe('connectGoogleCalendarImport', () => {
    it('rejects unauthenticated', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendarImport('/settings')).rejects.toThrow('Unauthorized')
      expect(mockRedirect).not.toHaveBeenCalled()
    })
    it('checks auth before the redirect input', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendarImport(42)).rejects.toThrow('Unauthorized')
    })
    it('rate limits', async () => {
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connectGoogleCalendarImport('/settings')).rejects.toThrow('Too many requests')
      expect(mockRedirect).not.toHaveBeenCalled()
    })
    it('asks for the read scopes through the same incremental-consent flow', async () => {
      await connectGoogleCalendarImport('/settings')
      const requested = asked().scope.split(' ')
      expect(requested).toEqual(['openid', 'email', 'profile', OWNED, EVENTS_READ, LIST_READ])
    })
    it('sanitizes a non-relative redirectTo to /', async () => {
      await connectGoogleCalendarImport('//evil.example')
      expect(asked().returnTo).toBe('/')
    })
  })

  // `redirectTo` is the client's value: only a same-origin path is kept (#514).
  describe('connect redirect target', () => {
    const CONNECTS = [connectGoogleCalendar, connectGoogleCalendarImport] as const

    it.each(['/calendar', '/settings#google-import'])(
      'keeps the same-origin path %s',
      async (to) => {
        for (const connect of CONNECTS) {
          await connect(to)
          expect(asked().returnTo).toBe(to)
        }
      },
    )

    it.each(['/\\evil', '/\\\\evil', '//evil', 'https://evil.example', '/\t/evil', '/\n/evil'])(
      'falls back to / for %j',
      async (to) => {
        for (const connect of CONNECTS) {
          await connect(to)
          expect(asked().returnTo).toBe('/')
        }
      },
    )

    // Zod at the boundary (#515): a value that is not a string is refused the
    // way the file's other bad input is, before any sign-in starts.
    it.each([
      ['a number', 42],
      ['null', null],
      ['undefined', undefined],
      ['an object', {}],
      ['an array holding a path', ['/calendar']],
      ['an object that prints as a path', { toString: () => '/calendar' }],
      ['a path too long for the connect cookie', `/${'a'.repeat(1024)}`],
      ['a short path of wide characters, too long in bytes', `/${'日'.repeat(342)}`],
    ])('refuses %s with Invalid input', async (_label, to) => {
      for (const connect of CONNECTS) {
        const refusal = connect(to as never)
        await expect(refusal).rejects.toThrow('Invalid input')
        await expect(refusal).rejects.not.toBeInstanceOf(TypeError)
      }
      expect(mockRedirect).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['active', 'keeps the import access they gave'],
    ['reconnect_needed', 'asks for the import access again'],
  ])('reconnecting an import that is %s %s', async (status) => {
    mockGetConnection.mockResolvedValue({ status, scopes: CALENDAR_IMPORT_CONNECT_SCOPE })
    await connectGoogleCalendar('/settings')
    expect(asked().scope).toBe(CALENDAR_IMPORT_CONNECT_SCOPE)
  })

  describe('the consent it starts', () => {
    it.each([
      [connectGoogleCalendar, CALENDAR_CONNECT_SCOPE],
      [connectGoogleCalendarImport, CALENDAR_IMPORT_CONNECT_SCOPE],
    ])('writes the signed cookie and goes to Google’s consent', async (connect, scope) => {
      await connect('/settings#integrations')
      const url = new URL(mockRedirect.mock.lastCall![0] as string)
      expect(url.origin).toBe('https://accounts.google.com')
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.test/api/connect/google/callback',
      )
      const [name, , options] = mockSetCookie.mock.lastCall! as [string, string, unknown]
      expect(name).toBe(connectCookieName('google'))
      expect(options).toBe(CONNECT_COOKIE_OPTIONS)
      expect(asked()).toMatchObject({ scope, userId: 'u1', returnTo: '/settings#integrations' })
      expect(url.href).not.toContain(asked().verifier)
    })

    it('is the fake Google’s when the test-only root is set', async () => {
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      await connectGoogleCalendar('/settings')
      expect(mockRedirect.mock.lastCall![0]).toMatch(/^http:\/\/127\.0\.0\.1:4794\/authorize\?/)
      vi.unstubAllEnvs()
    })
  })

  describe('disconnectGoogleCalendar', () => {
    it('revokes decrypted refresh token via POST body and forgets the connection', async () => {
      mockDelete.mockResolvedValue(forgot([encryptToken('rt-plain')]))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: false })
      // The repo's MSW server (tests/setup.ts) intercepts the global fetch and,
      // on passthrough for an unhandled request, re-invokes it with a single
      // normalized Request object rather than the (url, init) pair our code
      // called it with — read the call in that shape.
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('https://oauth2.googleapis.com/revoke')
      expect(request.method).toBe('POST')
      expect(await request.text()).toBe(`token=${encodeURIComponent('rt-plain')}`)
      expect(request.url).not.toContain('rt-plain')
      expect(mockDelete).toHaveBeenCalledExactlyOnceWith('u1')
    })
    it('revokes at the e2e fake Google when the test-only root is set', async () => {
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      mockDelete.mockResolvedValue(forgot([encryptToken('rt')]))
      await disconnectGoogleCalendar()
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('http://127.0.0.1:4794/revoke')
      vi.unstubAllEnvs()
    })
    it('goes on to every other grant and the import when a revoke rejects', async () => {
      mockDelete.mockResolvedValue(forgot([encryptToken('rt'), encryptToken('rt-2')]))
      mockFetch.mockRejectedValueOnce(new Error('network'))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('gives a revoke a deadline, so a silent Google never holds the disconnect up', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
      mockDelete.mockResolvedValue(forgot([encryptToken('rt')]))
      await disconnectGoogleCalendar()
      expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.signal.aborted).toBe(true)
      timeout.mockRestore()
    })
    it('logs the status alone when Google refuses the revoke, and goes on', async () => {
      mockDelete.mockResolvedValue(forgot([encryptToken('rt')]))
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 })
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true })
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { status: 503, userId: 'u1' },
        'Google refused a token revoke',
      )
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('goes on without a revoke when a stored token is undecryptable (rotated key)', async () => {
      mockDelete.mockResolvedValue(forgot(['v1:AAAA:AAAA:AAAA']))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDelete).toHaveBeenCalledOnce()
    })
    it.each([
      ['someone else uses the account', () => mockInUse.mockResolvedValueOnce(true)],
      ['that could not be told', () => mockInUse.mockRejectedValueOnce(new Error('down'))],
    ])('leaves the grant at Google, and says so, when %s', async (_case, given) => {
      given()
      mockDelete.mockResolvedValue(forgot([encryptToken('rt')]))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('makes no revoke call when nothing was handed back to revoke', async () => {
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: false })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDelete).toHaveBeenCalled()
    })
    it('rate limits', async () => {
      mockDisconnectLimit.mockResolvedValueOnce({ success: false })
      await expect(disconnectGoogleCalendar()).rejects.toThrow('Too many requests')
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
    // #407: its own window, so a burst of other actions (Sync now, picks) on
    // the shared limiter can never block a person disconnecting.
    it('spends its own limiter, never the shared one (#407)', async () => {
      mockLimit.mockResolvedValue({ success: false })
      await disconnectGoogleCalendar()
      expect(mockDisconnectLimit).toHaveBeenCalledExactlyOnceWith('u1')
      expect(mockLimit).not.toHaveBeenCalled()
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('fails OPEN when its limiter is unreachable', async () => {
      mockDisconnectLimit.mockRejectedValueOnce(new Error('upstash down'))
      const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await disconnectGoogleCalendar()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
      reported.mockRestore()
    })
    it('rejects unauthenticated', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(disconnectGoogleCalendar()).rejects.toThrow('Unauthorized')
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
    it('still stops the import when there is no connection', async () => {
      await disconnectGoogleCalendar()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDelete).toHaveBeenCalledOnce()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
    })
    it('keeps the imported rows when no answer is given, after clearing the tokens', async () => {
      await disconnectGoogleCalendar()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
      expect(mockDelete.mock.invocationCallOrder[0]!).toBeLessThan(
        mockDisconnectImport.mock.invocationCallOrder[0]!,
      )
      expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
    })
    it.each(['keep', 'remove'] as const)('passes the %s answer to the import', async (imported) => {
      await disconnectGoogleCalendar({ imported })
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', imported, expect.any(Date))
    })
    it.each([
      ['an unknown answer', { imported: 'all' }],
      ['an extra key such as a user id', { imported: 'remove', userId: 'u2' }],
      ['a bare string', 'remove'],
    ])('refuses %s before revoking or clearing anything', async (_label, input) => {
      mockDelete.mockResolvedValue(forgot([encryptToken('rt')]))
      await expect(disconnectGoogleCalendar(input)).rejects.toThrow('Invalid input')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDelete).not.toHaveBeenCalled()
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
  })
})
