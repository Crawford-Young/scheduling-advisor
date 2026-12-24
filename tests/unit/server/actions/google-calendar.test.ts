import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
const mockAuth = vi.hoisted(() => vi.fn())
const mockSignIn = vi.hoisted(() => vi.fn())
vi.mock('@/auth', () => ({ auth: mockAuth, signIn: mockSignIn }))
const mockLimit = vi.hoisted(() => vi.fn())
const mockDisconnectLimit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: mockLimit },
  googleDisconnectRatelimit: { limit: mockDisconnectLimit },
}))
const mockFindFirst = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockSet = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({
  db: {
    query: { accounts: { findFirst: mockFindFirst } },
    update: mockUpdate,
  },
}))
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)
const mockDisconnectImport = vi.hoisted(() => vi.fn())
vi.mock('@/server/google-import/manage', () => ({ disconnectImport: mockDisconnectImport }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const mockCookieSet = vi.hoisted(() => vi.fn())
vi.mock('next/headers', () => ({ cookies: async () => ({ set: mockCookieSet }) }))

import {
  connectGoogleCalendar,
  connectGoogleCalendarImport,
  disconnectGoogleCalendar,
} from '@/server/actions/google-calendar'
import { CALENDAR_CONNECT_SCOPE, CALENDAR_IMPORT_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { encryptToken } from '@/lib/token-crypto'
import { GOOGLE_CONNECT_COOKIE } from '@/server/google-link-refusal'
import { revalidatePath } from 'next/cache'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'

describe('google-calendar actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue({ user: { id: 'u1' } })
    mockLimit.mockResolvedValue({ success: true })
    mockDisconnectLimit.mockResolvedValue({ success: true })
    mockUpdate.mockReturnValue({ set: mockSet.mockReturnValue({ where: mockWhere }) })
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
    it('sanitizes non-relative redirectTo to /', async () => {
      await connectGoogleCalendar('https://evil.example')
      expect(mockSignIn).toHaveBeenCalledWith('google', { redirectTo: '/' }, expect.anything())
    })
    it('sanitizes protocol-relative redirectTo to /', async () => {
      await connectGoogleCalendar('//evil.example')
      expect(mockSignIn).toHaveBeenCalledWith('google', { redirectTo: '/' }, expect.anything())
    })
    it('rate limits', async () => {
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connectGoogleCalendar('/settings')).rejects.toThrow('Too many requests')
    })
    it('fails OPEN when the rate limiter is unreachable: reports it and still connects', async () => {
      mockLimit.mockRejectedValueOnce(new Error('upstash down'))
      const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await connectGoogleCalendar('/settings')
      expect(mockSignIn).toHaveBeenCalledTimes(1)
      expect(reported).toHaveBeenCalledTimes(1)
      reported.mockRestore()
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
          expect(mockCookieSet).toHaveBeenCalledWith(GOOGLE_CONNECT_COOKIE)
        })
        await connect('/settings')
        expect(mockCookieSet).toHaveBeenCalledTimes(1)
        expect(mockSignIn).toHaveBeenCalledTimes(1)
      },
    )
    it('is not set when the connect is refused before Google', async () => {
      mockAuth.mockResolvedValueOnce(null as never)
      await expect(connectGoogleCalendar('/settings')).rejects.toThrow('Unauthorized')
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connectGoogleCalendarImport('/settings')).rejects.toThrow('Too many requests')
      await expect(connectGoogleCalendar(42)).rejects.toThrow('Invalid input')
      expect(mockCookieSet).not.toHaveBeenCalled()
    })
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
    it('rate limits', async () => {
      mockLimit.mockResolvedValueOnce({ success: false })
      await expect(connectGoogleCalendarImport('/settings')).rejects.toThrow('Too many requests')
      expect(mockSignIn).not.toHaveBeenCalled()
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
    it('sanitizes a non-relative redirectTo to /', async () => {
      await connectGoogleCalendarImport('//evil.example')
      expect(mockSignIn).toHaveBeenCalledWith('google', { redirectTo: '/' }, expect.anything())
    })
  })

  // `redirectTo` is the client's value: only a same-origin path is kept (#514).
  describe('connect redirect target', () => {
    const CONNECTS = [connectGoogleCalendar, connectGoogleCalendarImport] as const

    function redirectUsed(): unknown {
      return (mockSignIn.mock.calls[0] as [string, { redirectTo: string }])[1].redirectTo
    }

    it.each(['/calendar', '/settings#google-import'])(
      'keeps the same-origin path %s',
      async (to) => {
        for (const connect of CONNECTS) {
          mockSignIn.mockClear()
          await connect(to)
          expect(redirectUsed()).toBe(to)
        }
      },
    )

    it.each(['/\\evil', '/\\\\evil', '//evil', 'https://evil.example', '/\t/evil', '/\n/evil'])(
      'falls back to / for %j',
      async (to) => {
        for (const connect of CONNECTS) {
          mockSignIn.mockClear()
          await connect(to)
          expect(redirectUsed()).toBe('/')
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
    ])('refuses %s with Invalid input', async (_label, to) => {
      for (const connect of CONNECTS) {
        const refusal = connect(to as never)
        await expect(refusal).rejects.toThrow('Invalid input')
        await expect(refusal).rejects.not.toBeInstanceOf(TypeError)
      }
      expect(mockSignIn).not.toHaveBeenCalled()
    })
  })

  describe('disconnectGoogleCalendar', () => {
    it('revokes decrypted refresh token via POST body and clears fields', async () => {
      mockFindFirst.mockResolvedValue({
        refresh_token: encryptToken('rt-plain'),
        scope: `openid email profile ${EVENTS} ${FREEBUSY} ${OWNED}`,
      })
      await disconnectGoogleCalendar()
      // The repo's MSW server (tests/setup.ts) intercepts the global fetch and,
      // on passthrough for an unhandled request, re-invokes it with a single
      // normalized Request object rather than the (url, init) pair our code
      // called it with — read the call in that shape.
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('https://oauth2.googleapis.com/revoke')
      expect(request.method).toBe('POST')
      expect(await request.text()).toBe(`token=${encodeURIComponent('rt-plain')}`)
      expect(request.url).not.toContain('rt-plain')
      const setArg = mockSet.mock.calls[0]![0]
      expect(setArg).toMatchObject({
        access_token: null,
        refresh_token: null,
        expires_at: null,
        scope: 'openid email profile',
      })
    })
    it('revokes at the e2e fake Google when the test-only root is set', async () => {
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      mockFindFirst.mockResolvedValue({ refresh_token: encryptToken('rt'), scope: 'openid' })
      await disconnectGoogleCalendar()
      const [request] = mockFetch.mock.calls[0]! as [Request]
      expect(request.url).toBe('http://127.0.0.1:4794/revoke')
      vi.unstubAllEnvs()
    })
    it('strips the import read scopes too, so a disconnect stops import', async () => {
      mockFindFirst.mockResolvedValue({
        refresh_token: encryptToken('rt'),
        scope: `openid email profile ${OWNED} ${EVENTS_READ} ${LIST_READ}`,
      })
      await disconnectGoogleCalendar()
      expect(mockSet.mock.calls[0]![0]).toMatchObject({ scope: 'openid email profile' })
    })
    it('clears fields even when revoke fetch rejects', async () => {
      mockFindFirst.mockResolvedValue({ refresh_token: encryptToken('rt'), scope: 'openid' })
      mockFetch.mockRejectedValueOnce(new Error('network'))
      await disconnectGoogleCalendar()
      expect(mockSet).toHaveBeenCalled()
    })
    it('clears fields and skips revoke when the stored token is undecryptable (rotated key)', async () => {
      mockFindFirst.mockResolvedValue({
        refresh_token: 'v1:AAAA:AAAA:AAAA', // malformed: still clears on disconnect
        scope: `openid ${OWNED}`,
      })
      await disconnectGoogleCalendar()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockSet.mock.calls[0]![0]).toMatchObject({
        access_token: null,
        refresh_token: null,
        scope: 'openid',
      })
    })
    it('skips revoke call when no refresh token, still clears', async () => {
      mockFindFirst.mockResolvedValue({ refresh_token: null, scope: 'openid' })
      await disconnectGoogleCalendar()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockSet).toHaveBeenCalled()
    })
    it('rate limits', async () => {
      mockDisconnectLimit.mockResolvedValueOnce({ success: false })
      await expect(disconnectGoogleCalendar()).rejects.toThrow('Too many requests')
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
    // #407: its own window, so a burst of other actions (Sync now, picks) on
    // the shared limiter can never block a person disconnecting.
    it('spends its own limiter, never the shared one (#407)', async () => {
      mockFindFirst.mockResolvedValue({ refresh_token: null, scope: 'openid' })
      mockLimit.mockResolvedValue({ success: false })
      await disconnectGoogleCalendar()
      expect(mockDisconnectLimit).toHaveBeenCalledExactlyOnceWith('u1')
      expect(mockLimit).not.toHaveBeenCalled()
      expect(mockDisconnectImport).toHaveBeenCalled()
    })
    it('fails OPEN when its limiter is unreachable', async () => {
      mockFindFirst.mockResolvedValue({ refresh_token: null, scope: 'openid' })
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
    it('still clears and stops the import when there is no Google account row', async () => {
      mockFindFirst.mockResolvedValue(undefined)
      await disconnectGoogleCalendar()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockSet.mock.calls[0]![0]).toMatchObject({ refresh_token: null })
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
    })
    it('keeps the imported rows when no answer is given, after clearing the tokens', async () => {
      mockFindFirst.mockResolvedValue({ refresh_token: null, scope: 'openid' })
      await disconnectGoogleCalendar()
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', 'keep', expect.any(Date))
      expect(mockSet.mock.invocationCallOrder[0]!).toBeLessThan(
        mockDisconnectImport.mock.invocationCallOrder[0]!,
      )
      expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
    })
    it.each(['keep', 'remove'] as const)('passes the %s answer to the import', async (imported) => {
      mockFindFirst.mockResolvedValue({ refresh_token: null, scope: 'openid' })
      await disconnectGoogleCalendar({ imported })
      expect(mockDisconnectImport).toHaveBeenCalledWith('u1', imported, expect.any(Date))
    })
    it.each([
      ['an unknown answer', { imported: 'all' }],
      ['an extra key such as a user id', { imported: 'remove', userId: 'u2' }],
      ['a bare string', 'remove'],
    ])('refuses %s before revoking or clearing anything', async (_label, input) => {
      mockFindFirst.mockResolvedValue({ refresh_token: encryptToken('rt'), scope: 'openid' })
      await expect(disconnectGoogleCalendar(input)).rejects.toThrow('Invalid input')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockSet).not.toHaveBeenCalled()
      expect(mockDisconnectImport).not.toHaveBeenCalled()
    })
  })
})
