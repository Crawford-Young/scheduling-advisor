import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockEnv = vi.hoisted(() => ({
  TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
  AUTH_GOOGLE_ID: 'client-id',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
}))
vi.mock('@/env', () => ({ env: mockEnv }))
const mockSwitch = vi.hoisted(() => ({ on: false }))
vi.mock('@/server/connections/own-connect', async (importOriginal) => {
  // Loaded, so the module counts as covered.
  await importOriginal()
  return {
    get GOOGLE_OWN_CONNECT() {
      return mockSwitch.on
    },
  }
})
const mockAuth = vi.hoisted(() => vi.fn())
const mockSignIn = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: mockAuth, signIn: mockSignIn }))
const mockLimit = vi.hoisted(() => vi.fn())
const mockDisconnectLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({
  redis: { set: () => Promise.resolve('OK'), eval: () => Promise.resolve(1) },
  ratelimit: { limit: mockLimit },
  googleDisconnectRatelimit: { limit: mockDisconnectLimit },
}))
const mockGetConnection = vi.hoisted(() => vi.fn())
const mockDrop = vi.hoisted(() => vi.fn())
const mockForget = vi.hoisted(() => vi.fn())
const mockInUse = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/store', () => ({
  getConnection: mockGetConnection,
  dropGoogleGrants: mockDrop,
  forgetGoogleConnection: mockForget,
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
import { GOOGLE_CONNECT_COOKIE } from '@/server/google-link-refusal'
import { revalidatePath } from 'next/cache'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
/** What the store answers for the grants it let go. */
const forgot = (tokens: readonly string[]) =>
  tokens.map((token, i) => ({ providerAccountId: `google-${i}`, tokens: [{ token }] }))
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'

describe('google-calendar actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    mockLimit.mockResolvedValue({ success: true })
    mockDisconnectLimit.mockResolvedValue({ success: true })
    mockGetConnection.mockResolvedValue(null)
    mockDrop.mockResolvedValue(forgot([]))
    mockSwitch.on = false
    mockFetch.mockResolvedValue({ ok: true })
    mockDisconnectImport.mockResolvedValue(undefined)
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
    it('fires signIn with elevated authorization params', async () => {
      await connectGoogleCalendar('/settings')
      expect(mockSignIn).toHaveBeenCalledWith(
        'google',
        { redirectTo: '/settings' },
        {
          scope: CALENDAR_CONNECT_SCOPE,
          access_type: 'offline',
          prompt: 'consent',
          include_granted_scopes: 'true',
        },
      )
    })
    it('requests the owned-calendars events scope, not the broader events scope', async () => {
      await connectGoogleCalendar('/settings')
      const requested = (mockSignIn.mock.calls[0]![2] as { scope: string }).scope.split(' ')
      expect(requested).toEqual(['openid', 'email', 'profile', OWNED])
    })
  })

  // One Google account per person at sign-in: the callback names a refused
  // link by the way in, so each connect marks itself before leaving for Google.
  describe('the connect cookie', () => {
    it.each([
      ['connectGoogleCalendar', connectGoogleCalendar],
      ['connectGoogleCalendarImport', connectGoogleCalendarImport],
    ])(
      '%s marks the way in as a connect before sending the person to Google',
      async (_, connect) => {
        mockSignIn.mockImplementationOnce(async () => {
          expect(mockSetCookie).toHaveBeenCalledWith(GOOGLE_CONNECT_COOKIE)
        })
        await connect('/settings')
        expect(mockSetCookie).toHaveBeenCalledTimes(1)
        expect(mockSignIn).toHaveBeenCalledTimes(1)
      },
    )
  })

  describe('connectGoogleCalendarImport', () => {
    it('rejects unauthenticated', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendarImport('/settings')).rejects.toThrow('Unauthorized')
      expect(mockSignIn).not.toHaveBeenCalled()
    })
    it('checks auth before the redirect input', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendarImport(42)).rejects.toThrow('Unauthorized')
    })
    it('asks for the read scopes through the same incremental-consent flow', async () => {
      await connectGoogleCalendarImport('/settings')
      expect(mockSignIn).toHaveBeenCalledWith(
        'google',
        { redirectTo: '/settings' },
        {
          scope: CALENDAR_IMPORT_CONNECT_SCOPE,
          access_type: 'offline',
          prompt: 'consent',
          include_granted_scopes: 'true',
        },
      )
      const requested = (mockSignIn.mock.calls[0]![2] as { scope: string }).scope.split(' ')
      expect(requested).toEqual(['openid', 'email', 'profile', OWNED, EVENTS_READ, LIST_READ])
    })
  })

  // Both connects: the Auth.js one while the switch is off, and Cybond's own.
  describe.each([
    ['the Auth.js connect', false],
    ['Cybond\u2019s own connect', true],
  ])('inputs and limits of %s', (_way, ownConnect) => {
    const CONNECTS = [connectGoogleCalendar, connectGoogleCalendarImport] as const

    beforeEach(() => {
      mockSwitch.on = ownConnect
      mockRedirect.mockImplementation(() => {
        throw new Error('NEXT_REDIRECT')
      })
    })

    /** Runs a connect, and answers where the person comes back to. */
    async function returnsTo(
      connect: (to: unknown) => Promise<void>,
      to: string,
    ): Promise<unknown> {
      mockSignIn.mockClear()
      mockRedirect.mockClear()
      mockSetCookie.mockClear()
      if (!ownConnect) {
        await connect(to)
        expect(mockSignIn).toHaveBeenCalledExactlyOnceWith(
          'google',
          { redirectTo: expect.any(String) },
          expect.anything(),
        )
        return (mockSignIn.mock.calls[0] as [string, { redirectTo: string }])[1].redirectTo
      }
      await expect(connect(to)).rejects.toThrow('NEXT_REDIRECT')
      expect(mockSignIn).not.toHaveBeenCalled()
      // What `startConnect` was given: the path sealed in the cookie, the state in the URL.
      const url = new URL(mockRedirect.mock.lastCall![0] as string)
      expect(url.searchParams.get('scope')).toBe(
        connect === connectGoogleCalendar ? CALENDAR_CONNECT_SCOPE : CALENDAR_IMPORT_CONNECT_SCOPE,
      )
      const [, sealed] = mockSetCookie.mock.lastCall! as [string, string]
      return openConnect(sealed, {
        provider: 'google',
        key: connectKey(mockEnv.AUTH_SECRET, 'google'),
        nowSeconds: Math.floor(Date.now() / 1000),
        userId: 'u1',
        state: url.searchParams.get('state'),
      })!.returnTo
    }

    function expectNotStarted(): void {
      expect(mockSignIn).not.toHaveBeenCalled()
      expect(mockRedirect).not.toHaveBeenCalled()
      expect(mockSetCookie).not.toHaveBeenCalled()
    }

    it.each(['/calendar', '/settings#google-import'])(
      'keeps the same-origin path %s',
      async (to) => {
        for (const connect of CONNECTS) expect(await returnsTo(connect, to)).toBe(to)
      },
    )

    it.each(['/\\evil', '/\\\\evil', '//evil', 'https://evil.example', '/\t/evil', '/\n/evil'])(
      'falls back to / for %j',
      async (to) => {
        for (const connect of CONNECTS) expect(await returnsTo(connect, to)).toBe('/')
      },
    )

    // Zod at the boundary (#515): a value that is not a string is refused the
    // way the file's other bad input is, before any connect starts.
    it.each([
      ['a number', 42],
      ['null', null],
      ['undefined', undefined],
      ['an object', {}],
      ['an array holding a path', ['/calendar']],
      ['an object that prints as a path', { toString: () => '/calendar' }],
      ['a path too long for the connect cookie', `/${'a'.repeat(1024)}`],
      ['a short path of wide characters, too long in bytes', `/${'\u65e5'.repeat(342)}`],
    ])('refuses %s with Invalid input', async (_label, to) => {
      for (const connect of CONNECTS) {
        const refusal = connect(to as never)
        await expect(refusal).rejects.toThrow('Invalid input')
        await expect(refusal).rejects.not.toBeInstanceOf(TypeError)
      }
      expectNotStarted()
    })

    it.each(CONNECTS)('rate limits %o', async (connect) => {
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connect('/settings')).rejects.toThrow('Too many requests')
      expectNotStarted()
    })

    it('fails OPEN when the rate limiter is unreachable: reports it and still connects', async () => {
      mockLimit.mockRejectedValueOnce(new Error('upstash down'))
      const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      expect(await returnsTo(connectGoogleCalendar, '/settings')).toBe('/settings')
      expect(reported).toHaveBeenCalledTimes(1)
      reported.mockRestore()
    })

    it('starts nothing for a signed-out caller', async () => {
      mockAuth.mockResolvedValue(null)
      for (const connect of CONNECTS) {
        await expect(connect('/settings')).rejects.toThrow('Unauthorized')
        // Auth is looked at before the input.
        await expect(connect(42)).rejects.toThrow('Unauthorized')
      }
      expectNotStarted()
    })
  })

  it.each([
    ['active', 'keeps the import access they gave'],
    ['reconnect_needed', 'asks for the import access again'],
  ])('reconnecting an import that is %s %s', async (status) => {
    mockGetConnection.mockResolvedValue({ status, scopes: CALENDAR_IMPORT_CONNECT_SCOPE })
    await connectGoogleCalendar('/settings')
    expect(mockSignIn.mock.calls[0]![2]).toMatchObject({ scope: CALENDAR_IMPORT_CONNECT_SCOPE })
  })

  describe('the connect that is not a sign-in (GOOGLE_OWN_CONNECT)', () => {
    beforeEach(() => {
      mockSwitch.on = true
      mockRedirect.mockImplementation(() => {
        throw new Error('NEXT_REDIRECT')
      })
    })

    it.each([
      [connectGoogleCalendar, CALENDAR_CONNECT_SCOPE],
      [connectGoogleCalendarImport, CALENDAR_IMPORT_CONNECT_SCOPE],
    ])('writes the signed cookie and goes to Google’s consent', async (connect, scope) => {
      await expect(connect('/settings#integrations')).rejects.toThrow('NEXT_REDIRECT')
      expect(mockSignIn).not.toHaveBeenCalled()
      const url = new URL(mockRedirect.mock.lastCall![0] as string)
      expect(url.origin).toBe('https://accounts.google.com')
      expect(url.searchParams.get('scope')).toBe(scope)
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.example.test/api/connect/google/callback',
      )
      const [name, sealed, options] = mockSetCookie.mock.lastCall! as [string, string, unknown]
      expect(name).toBe(connectCookieName('google'))
      expect(options).toBe(CONNECT_COOKIE_OPTIONS)
      const ticket = openConnect(sealed, {
        provider: 'google',
        key: connectKey(mockEnv.AUTH_SECRET, 'google'),
        nowSeconds: Math.floor(Date.now() / 1000),
        userId: 'u1',
        state: url.searchParams.get('state'),
      })
      expect(ticket).toMatchObject({ userId: 'u1', returnTo: '/settings#integrations' })
      expect(url.href).not.toContain(ticket!.verifier)
    })

    it('keeps the old connect while the switch is off', async () => {
      mockSwitch.on = false
      await connectGoogleCalendar('/settings')
      expect(mockSignIn).toHaveBeenCalledOnce()
      // Only the mark that names a refused link: no ticket of the connect flow.
      expect(mockSetCookie.mock.calls).toEqual([[GOOGLE_CONNECT_COOKIE]])
    })

    it('is what the e2e fake Google gets, whatever the switch says', async () => {
      mockSwitch.on = false
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      await expect(connectGoogleCalendar('/settings')).rejects.toThrow('NEXT_REDIRECT')
      expect(mockRedirect.mock.lastCall![0]).toMatch(/^http:\/\/127\.0\.0\.1:4794\/authorize\?/)
      expect(mockSignIn).not.toHaveBeenCalled()
      vi.unstubAllEnvs()
    })

    it('leaves the switch in charge in production', async () => {
      mockSwitch.on = false
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      await connectGoogleCalendar('/settings')
      expect(mockSignIn).toHaveBeenCalledOnce()
      expect(mockRedirect).not.toHaveBeenCalled()
      vi.unstubAllEnvs()
    })
  })

  describe('disconnectGoogleCalendar', () => {
    it('revokes decrypted refresh token via POST body and forgets the connection', async () => {
      mockDrop.mockResolvedValue(forgot([encryptToken('rt-plain')]))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: false, unfinished: null })
      // The repo's MSW server (tests/setup.ts) intercepts the global fetch and,
      // on passthrough for an unhandled request, re-invokes it with a single
      // normalized Request object rather than the (url, init) pair our code
      // called it with — read the call in that shape.
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('https://oauth2.googleapis.com/revoke')
      expect(request.method).toBe('POST')
      expect(await request.text()).toBe(`token=${encodeURIComponent('rt-plain')}`)
      expect(request.url).not.toContain('rt-plain')
      expect(mockDrop).toHaveBeenCalledExactlyOnceWith('u1')
    })
    it('revokes at the e2e fake Google when the test-only root is set', async () => {
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      await disconnectGoogleCalendar()
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('http://127.0.0.1:4794/revoke')
      vi.unstubAllEnvs()
    })
    it('goes on to every other grant and the import when a revoke rejects', async () => {
      mockDrop.mockResolvedValue(forgot([encryptToken('rt'), encryptToken('rt-2')]))
      mockFetch.mockRejectedValueOnce(new Error('network'))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true, unfinished: null })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('gives a revoke a deadline, so a silent Google never holds the disconnect up', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      await disconnectGoogleCalendar()
      expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.signal.aborted).toBe(true)
      timeout.mockRestore()
    })
    it('logs the status alone when Google refuses the revoke, and goes on', async () => {
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 })
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true, unfinished: null })
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { event: 'google_revoke_failed', userId: 'u1', status: 503 },
        'Google token not revoked',
      )
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('goes on without a revoke when a stored token is undecryptable (rotated key)', async () => {
      mockDrop.mockResolvedValue(forgot(['v1:AAAA:AAAA:AAAA']))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true, unfinished: null })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDrop).toHaveBeenCalledOnce()
    })
    it.each([
      [
        'says nothing more, while a connection still uses it',
        () => mockInUse.mockResolvedValueOnce(true),
        false,
      ],
      [
        'says so, when that could not be told',
        () => mockInUse.mockRejectedValueOnce(new Error('down')),
        true,
      ],
    ])('leaves the grant at Google, and %s', async (_case, given, leftAtGoogle) => {
      given()
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle, unfinished: null })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    // A second try finds no grant left to end, so this answer is the only one that can say it.
    it('says both when Google keeps the grant and the import cannot be stopped', async () => {
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      mockFetch.mockRejectedValueOnce(new Error('network'))
      mockDisconnectImport.mockRejectedValueOnce(new Error('db down'))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: true, unfinished: 'import' })
      expect(logger.error).toHaveBeenLastCalledWith(
        { err: new Error('db down'), userId: 'u1' },
        'A disconnected Google import was not stopped',
      )
      expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
      // It still names the account the picked calendars came from.
      expect(mockForget).not.toHaveBeenCalled()
    })
    it('says the import stopped when only forgetting the account fails', async () => {
      mockForget.mockRejectedValueOnce(new Error('db down'))
      expect(await disconnectGoogleCalendar()).toEqual({
        leftAtGoogle: false,
        unfinished: 'disconnect',
      })
      expect(logger.error).toHaveBeenLastCalledWith(
        { err: new Error('db down'), userId: 'u1' },
        'A Google disconnect was not finished after its import stopped',
      )
      expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
    })
    it('forgets which account it was once the import has stopped', async () => {
      await disconnectGoogleCalendar()
      expect(mockForget).toHaveBeenCalledExactlyOnceWith('u1')
      expect(mockForget.mock.invocationCallOrder[0]!).toBeGreaterThan(
        mockDisconnectImport.mock.invocationCallOrder[0]!,
      )
    })
    // The line names no account: the person could remove the one still in use.
    it('says nothing of a grant left at Google beside one still in use', async () => {
      mockDrop.mockResolvedValue(forgot([encryptToken('rt'), encryptToken('rt-2')]))
      mockInUse.mockResolvedValueOnce(true)
      mockFetch.mockRejectedValueOnce(new Error('network'))
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: false, unfinished: null })
      expect(mockFetch).toHaveBeenCalledOnce()
    })
    it('makes no revoke call when nothing was handed back to revoke', async () => {
      expect(await disconnectGoogleCalendar()).toEqual({ leftAtGoogle: false, unfinished: null })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDrop).toHaveBeenCalled()
    })
    it('fails with nothing revoked or stopped when the grants cannot be dropped', async () => {
      mockDrop.mockRejectedValueOnce(new Error('db down'))
      await expect(disconnectGoogleCalendar()).rejects.toThrow('db down')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDisconnectImport).not.toHaveBeenCalled()
      expect(mockForget).not.toHaveBeenCalled()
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
      expect(mockDrop).toHaveBeenCalledOnce()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
    })
    it('keeps the imported rows when no answer is given, after clearing the tokens', async () => {
      await disconnectGoogleCalendar()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
      expect(mockDrop.mock.invocationCallOrder[0]!).toBeLessThan(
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
      mockDrop.mockResolvedValue(forgot([encryptToken('rt')]))
      await expect(disconnectGoogleCalendar(input)).rejects.toThrow('Invalid input')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockDrop).not.toHaveBeenCalled()
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
  })
})
