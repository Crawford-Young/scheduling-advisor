import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))

const mockEventsInsert = vi.hoisted(() => vi.fn())

interface RefreshedTokens {
  access_token?: string | null
  expiry_date?: number | null
}
type TokensListener = (tokens: RefreshedTokens) => void

let capturedCredentials: unknown
let capturedTokensListener: TokensListener | undefined

vi.mock('googleapis', () => {
  function MockOAuth2() {}
  MockOAuth2.prototype.setCredentials = function (credentials: unknown) {
    capturedCredentials = credentials
  }
  MockOAuth2.prototype.on = function (event: string, listener: TokensListener) {
    if (event === 'tokens') capturedTokensListener = listener
  }

  return {
    google: {
      auth: { OAuth2: MockOAuth2 },
      calendar: vi.fn().mockReturnValue({
        events: {
          insert: mockEventsInsert,
        },
      }),
    },
  }
})

// The store has its own tests, on a mocked and a real database: src/server/connections/store.test.ts.
const store = vi.hoisted(() => ({
  getConnection: vi.fn(),
  markReconnectNeeded: vi.fn(),
  saveAccessToken: vi.fn(),
}))
vi.mock('@/server/connections/store', () => store)

import { googleCalendarService } from '@/server/services/impl/google-calendar'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { createCipheriv } from 'crypto'
import { env } from '@/env'
import { encryptToken } from '@/lib/token-crypto'

/** A valid ciphertext made under a different key: what a rotated TOKEN_ENC_KEY leaves behind. */
function encryptUnderOtherKey(plain: string): string {
  const iv = Buffer.alloc(12, 3)
  const c = createCipheriv('aes-256-gcm', Buffer.alloc(32, 1), iv)
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`
}
import { logger } from '@/lib/logger'
import { isCybondInserted } from '@/lib/google-import'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FULL_SCOPE = `openid email profile ${OWNED}`

const REFRESH_TOKEN = encryptToken('plain-rt')
const CONNECTION = {
  id: 'connection-1',
  status: 'active',
  accessToken: encryptToken('plain-at'),
  refreshToken: REFRESH_TOKEN,
  expiresAt: new Date('2025-07-26T03:20:00Z'),
  scopes: FULL_SCOPE,
}
const READ = { id: 'connection-1', refreshToken: REFRESH_TOKEN }

describe('googleCalendarService', () => {
  const userId = 'user-123'
  const input = {
    title: 'Focus',
    start: new Date('2026-05-01T09:00:00Z'),
    end: new Date('2026-05-01T17:00:00Z'),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    capturedCredentials = undefined
    capturedTokensListener = undefined
    store.getConnection.mockResolvedValue(CONNECTION)
    store.markReconnectNeeded.mockResolvedValue(undefined)
    store.saveAccessToken.mockResolvedValue(undefined)
  })

  describe('getClient', () => {
    it('keeps the real Google host by default and takes the e2e loopback root when set', async () => {
      const { google } = await import('googleapis')
      mockEventsInsert.mockResolvedValue({ data: { id: 'g1', start: {}, end: {} } })
      vi.stubEnv('E2E_GOOGLE_API_ROOT', '')
      await googleCalendarService.createEvent(userId, input)
      expect(vi.mocked(google.calendar).mock.lastCall![0]).not.toHaveProperty('rootUrl')
      vi.stubEnv('E2E_GOOGLE_API_ROOT', 'http://127.0.0.1:4794/')
      await googleCalendarService.createEvent(userId, input)
      expect(vi.mocked(google.calendar).mock.lastCall![0]).toMatchObject({
        version: 'v3',
        rootUrl: 'http://127.0.0.1:4794/',
      })
      vi.unstubAllEnvs()
    })

    it.each([
      ['there is no connection', null],
      ['it needs a reconnect', { ...CONNECTION, status: 'reconnect_needed', refreshToken: null }],
      ['the calendar scope is missing', { ...CONNECTION, scopes: 'openid email profile' }],
      ['it holds only the old events scope', { ...CONNECTION, scopes: `openid ${EVENTS}` }],
    ])('throws CalendarNotConnectedError when %s', async (_case, connection) => {
      store.getConnection.mockResolvedValue(connection)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(store.getConnection).toHaveBeenCalledWith(userId, 'google')
      expect(mockEventsInsert).not.toHaveBeenCalled()
      expect(store.markReconnectNeeded).not.toHaveBeenCalled()
    })

    it.each([
      ['access token', { accessToken: encryptUnderOtherKey('at') }],
      ['refresh token', { refreshToken: encryptUnderOtherKey('rt') }],
      ['ciphertext', { accessToken: 'v1:AAAA:AAAA:AAAA' }],
    ])('asks for a reconnect when the %s cannot be decrypted', async (_case, tokens) => {
      const connection = { ...CONNECTION, ...tokens }
      store.getConnection.mockResolvedValue(connection)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(store.markReconnectNeeded).toHaveBeenCalledExactlyOnceWith({
        id: 'connection-1',
        refreshToken: connection.refreshToken,
      })
      expect(mockEventsInsert).not.toHaveBeenCalled()
      const warnArgs = JSON.stringify(vi.mocked(logger.warn).mock.calls)
      expect(warnArgs).toContain(userId)
      expect(warnArgs).not.toContain('AAAA')
    })

    it('keeps the connection when TOKEN_ENC_KEY is misconfigured', async () => {
      const mutableEnv = env as { TOKEN_ENC_KEY: string }
      const good = mutableEnv.TOKEN_ENC_KEY
      mutableEnv.TOKEN_ENC_KEY = Buffer.alloc(16, 7).toString('base64')
      try {
        await expect(googleCalendarService.createEvent(userId, input)).rejects.toThrow(
          'TOKEN_ENC_KEY must decode',
        )
      } finally {
        mutableEnv.TOKEN_ENC_KEY = good
      }
      expect(store.markReconnectNeeded).not.toHaveBeenCalled()
    })

    it('decrypts the stored tokens and sets expiry_date in ms', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      expect(capturedCredentials).toEqual({
        access_token: 'plain-at',
        refresh_token: 'plain-rt',
        expiry_date: CONNECTION.expiresAt.getTime(),
      })
    })

    it('needs only the refresh token: a copied connection has no access token yet', async () => {
      store.getConnection.mockResolvedValue({ ...CONNECTION, accessToken: null, expiresAt: null })
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      expect(capturedCredentials).toEqual({
        access_token: undefined,
        refresh_token: 'plain-rt',
        expiry_date: undefined,
      })
    })
  })

  describe('token refresh persistence', () => {
    it.each([
      ['with an expiry', 1753600000000, new Date(1753600000000)],
      ['without one', undefined, null],
    ])('saves a refreshed token %s, against the grant it read', async (_case, expiry, stored) => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      capturedTokensListener!({ access_token: 'refreshed-at', expiry_date: expiry })
      expect(store.saveAccessToken).toHaveBeenCalledExactlyOnceWith(READ, 'refreshed-at', stored)
    })

    it('ignores a tokens event carrying nothing to persist', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      capturedTokensListener!({})
      expect(store.saveAccessToken).not.toHaveBeenCalled()
    })

    it('logs instead of throwing when the refresh persist fails', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      store.saveAccessToken.mockRejectedValueOnce(new Error('db down'))
      capturedTokensListener!({ access_token: 'refreshed-at' })
      await vi.waitFor(() =>
        expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
          expect.objectContaining({ userId }),
          'Failed to persist refreshed Google tokens',
        ),
      )
    })
  })

  describe('revocation handling', () => {
    it.each([
      ['an invalid_grant answer', { response: { data: { error: 'invalid_grant' } } }],
      ['an invalid_grant message', new Error('invalid_grant: token has been revoked')],
    ])('%s asks for a reconnect of the grant it read', async (_case, rejection) => {
      mockEventsInsert.mockRejectedValueOnce(rejection)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(store.markReconnectNeeded).toHaveBeenCalledExactlyOnceWith(READ)
    })

    it.each([
      ['an error', new Error('boom')],
      ['a messageless non-Error', { status: 503 }],
    ])('rethrows %s untouched when it is no revocation', async (_case, rejection) => {
      mockEventsInsert.mockRejectedValueOnce(rejection)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBe(rejection)
      expect(store.markReconnectNeeded).not.toHaveBeenCalled()
    })
  })

  describe('createEvent', () => {
    it('creates and returns the event', async () => {
      mockEventsInsert.mockResolvedValue({
        data: {
          id: 'new-evt',
          summary: 'Run 5k',
          start: { dateTime: '2026-05-01T07:00:00Z' },
          end: { dateTime: '2026-05-01T08:00:00Z' },
        },
      })

      const event = await googleCalendarService.createEvent(userId, {
        title: 'Run 5k',
        start: new Date('2026-05-01T07:00:00Z'),
        end: new Date('2026-05-01T08:00:00Z'),
      })

      expect(event.id).toBe('new-evt')
      expect(event.title).toBe('Run 5k')
    })

    it('marks the insert as Cybond-made, so the import skips it (no loop)', async () => {
      mockEventsInsert.mockResolvedValue({ data: { id: 'new-evt' } })
      await googleCalendarService.createEvent(userId, input)
      const { requestBody } = mockEventsInsert.mock.calls[0]![0] as {
        requestBody: { extendedProperties?: { private?: Record<string, string> } }
      }
      expect(Object.keys(requestBody.extendedProperties?.private ?? {})).toEqual(['cybondEventId'])
      expect(isCybondInserted(requestBody)).toBe(true)
    })

    it('falls back to empty strings when response fields are null', async () => {
      mockEventsInsert.mockResolvedValue({
        data: { id: null, summary: null, start: null, end: null },
      })

      const event = await googleCalendarService.createEvent(userId, {
        title: 'Test',
        start: new Date('2026-05-01T07:00:00Z'),
        end: new Date('2026-05-01T08:00:00Z'),
      })

      expect(event.id).toBe('')
      expect(event.title).toBe('')
    })
  })
})
