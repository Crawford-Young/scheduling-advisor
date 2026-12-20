import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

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

const mockFindFirst = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockSet = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
vi.mock('@/db', () => ({
  db: {
    query: { accounts: { findFirst: mockFindFirst } },
    update: mockUpdate.mockReturnValue({ set: mockSet.mockReturnValue({ where: mockWhere }) }),
  },
}))

import { googleCalendarService } from '@/server/services/impl/google-calendar'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { createCipheriv } from 'crypto'
import { env } from '@/env'
import { encryptToken, decryptToken } from '@/lib/token-crypto'

/** A valid ciphertext made under a different key: what a rotated TOKEN_ENC_KEY leaves behind. */
function encryptUnderOtherKey(plain: string): string {
  const iv = Buffer.alloc(12, 3)
  const c = createCipheriv('aes-256-gcm', Buffer.alloc(32, 1), iv)
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`
}
import { logger } from '@/lib/logger'
import { isCybondInserted } from '@/lib/google-import'

const dialect = new PgDialect()
/** The clear's WHERE as SQL text and params, from the last `where` call. */
function lastClearWhere(): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(mockWhere.mock.lastCall![0] as SQL)
}

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FULL_SCOPE = `openid email profile ${OWNED}`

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
    mockFindFirst.mockResolvedValue({
      access_token: 'test-access-token',
      refresh_token: 'test-refresh-token',
      expires_at: 1753500000,
      scope: FULL_SCOPE,
    })
    mockUpdate.mockReturnValue({ set: mockSet.mockReturnValue({ where: mockWhere }) })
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

    it('throws CalendarNotConnectedError when no account row', async () => {
      mockFindFirst.mockResolvedValueOnce(null)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
    })

    it('throws CalendarNotConnectedError when calendar scopes missing', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: 'openid email profile',
      })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
    })

    it('throws CalendarNotConnectedError for a grant holding only the old events scope', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: 'at',
        refresh_token: 'rt',
        scope: `openid email profile ${EVENTS}`,
      })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(mockEventsInsert).not.toHaveBeenCalled()
    })

    it.each([
      ['access_token', { access_token: encryptUnderOtherKey('at'), refresh_token: null }],
      [
        'refresh_token',
        { access_token: encryptToken('at'), refresh_token: encryptUnderOtherKey('rt') },
      ],
      ['malformed ciphertext', { access_token: 'v1:AAAA:AAAA:AAAA', refresh_token: null }],
    ])(
      'clears the connection and throws not-connected when %s is undecryptable',
      async (_f, tokens) => {
        mockFindFirst.mockResolvedValue({ ...tokens, expires_at: 1, scope: FULL_SCOPE })
        await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
          CalendarNotConnectedError,
        )
        expect(mockSet).toHaveBeenCalledWith({
          access_token: null,
          refresh_token: null,
          expires_at: null,
          scope: 'openid email profile',
        })
        expect(mockEventsInsert).not.toHaveBeenCalled()
        const warnArgs = JSON.stringify(vi.mocked(logger.warn).mock.calls)
        expect(warnArgs).toContain(userId)
        expect(warnArgs).not.toContain('AAAA')
      },
    )

    it('clears only while the row still holds the undecryptable refresh token it read', async () => {
      const stale = encryptUnderOtherKey('rt')
      mockFindFirst.mockResolvedValue({
        access_token: encryptToken('at'),
        refresh_token: stale,
        expires_at: 1,
        scope: FULL_SCOPE,
      })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      const where = lastClearWhere()
      expect(where.sql).toContain('"accounts"."refresh_token" = $3')
      expect(where.params).toEqual([userId, 'google', stale])
    })

    it('clears a row with no refresh token only while it still has none', async () => {
      mockFindFirst.mockResolvedValue({
        access_token: encryptUnderOtherKey('at'),
        refresh_token: null,
        expires_at: 1,
        scope: FULL_SCOPE,
      })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      const where = lastClearWhere()
      expect(where.sql).toContain('"accounts"."refresh_token" is null')
      expect(where.params).toEqual([userId, 'google'])
    })

    it('does not clear tokens when TOKEN_ENC_KEY is misconfigured', async () => {
      const mutableEnv = env as { TOKEN_ENC_KEY: string }
      const good = mutableEnv.TOKEN_ENC_KEY
      mockFindFirst.mockResolvedValue({
        access_token: encryptToken('at'),
        refresh_token: null,
        expires_at: 1,
        scope: FULL_SCOPE,
      })
      mutableEnv.TOKEN_ENC_KEY = Buffer.alloc(16, 7).toString('base64')
      try {
        await expect(googleCalendarService.createEvent(userId, input)).rejects.toThrow(
          'TOKEN_ENC_KEY must decode',
        )
      } finally {
        mutableEnv.TOKEN_ENC_KEY = good
      }
      expect(mockSet).not.toHaveBeenCalled()
    })

    it('uses undefined for null refresh_token and absent expires_at', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: 'tok',
        refresh_token: null,
        scope: FULL_SCOPE,
      })
      mockEventsInsert.mockResolvedValue({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      expect(capturedCredentials).toEqual({
        access_token: 'tok',
        refresh_token: undefined,
        expiry_date: undefined,
      })
    })

    it('decrypts stored tokens and sets expiry_date in ms', async () => {
      mockFindFirst.mockResolvedValueOnce({
        access_token: encryptToken('plain-at'),
        refresh_token: encryptToken('plain-rt'),
        expires_at: 1753500000,
        scope: FULL_SCOPE,
      })
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      expect(capturedCredentials).toEqual({
        access_token: 'plain-at',
        refresh_token: 'plain-rt',
        expiry_date: 1753500000 * 1000,
      })
    })
  })

  describe('token refresh persistence', () => {
    it('persists refreshed tokens from the tokens event, encrypted', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      await capturedTokensListener!({ access_token: 'refreshed-at', expiry_date: 1753600000000 })
      const setArg = mockSet.mock.calls[0]![0]
      expect(decryptToken(setArg.access_token)).toBe('refreshed-at')
      expect(setArg.expires_at).toBe(1753600000)
    })

    it('ignores a tokens event carrying nothing to persist', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      await capturedTokensListener!({})
      expect(mockSet).not.toHaveBeenCalled()
    })

    it('logs instead of throwing when the refresh persist fails', async () => {
      mockEventsInsert.mockResolvedValueOnce({ data: {} })
      await googleCalendarService.createEvent(userId, input)
      mockWhere.mockRejectedValueOnce(new Error('db down'))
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
    it('invalid_grant clears tokens, strips calendar scopes, throws CalendarNotConnectedError', async () => {
      mockEventsInsert.mockRejectedValueOnce({ response: { data: { error: 'invalid_grant' } } })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      const setArg = mockSet.mock.calls[0]![0]
      expect(setArg.access_token).toBeNull()
      expect(setArg.refresh_token).toBeNull()
      expect(setArg.expires_at).toBeNull()
      expect(setArg.scope).toBe('openid email profile')
    })

    it('invalid_grant clears only while the row still holds the refresh token it read', async () => {
      mockEventsInsert.mockRejectedValueOnce({ response: { data: { error: 'invalid_grant' } } })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      const where = lastClearWhere()
      expect(where.sql).toContain('"accounts"."refresh_token" = $3')
      expect(where.params).toEqual([userId, 'google', 'test-refresh-token'])
    })

    it('invalid_grant on a reconnected grant strips both the old and new events scopes', async () => {
      const merged = `openid email profile ${EVENTS} ${OWNED}`
      mockFindFirst.mockResolvedValue({
        access_token: 'at',
        refresh_token: 'rt',
        expires_at: 1753500000,
        scope: merged,
      })
      mockEventsInsert.mockRejectedValueOnce({ response: { data: { error: 'invalid_grant' } } })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(mockSet.mock.calls[0]![0].scope).toBe('openid email profile')
    })

    it('treats an invalid_grant error message as revocation', async () => {
      mockEventsInsert.mockRejectedValueOnce(new Error('invalid_grant: token has been revoked'))
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(mockSet).toHaveBeenCalled()
    })

    it('clears to an empty scope when the account row is gone', async () => {
      mockFindFirst
        .mockResolvedValueOnce({
          access_token: 'at',
          refresh_token: 'rt',
          expires_at: 1753500000,
          scope: FULL_SCOPE,
        })
        .mockResolvedValueOnce(undefined)
      mockEventsInsert.mockRejectedValueOnce({ response: { data: { error: 'invalid_grant' } } })
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      const setArg = mockSet.mock.calls[0]![0]
      expect(setArg.scope).toBe('')
    })

    it('rethrows non-revocation errors untouched', async () => {
      mockEventsInsert.mockRejectedValueOnce(new Error('boom'))
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toThrow('boom')
      expect(mockSet).not.toHaveBeenCalled()
    })

    it('rethrows a messageless non-Error rejection untouched', async () => {
      const rejection = { status: 503 }
      mockEventsInsert.mockRejectedValueOnce(rejection)
      await expect(googleCalendarService.createEvent(userId, input)).rejects.toBe(rejection)
      expect(mockSet).not.toHaveBeenCalled()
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
