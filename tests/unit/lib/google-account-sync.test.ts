import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))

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

const mockSaveConnection = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/store', () => ({ saveConnection: mockSaveConnection }))

import { syncGoogleAccount, encryptAccountTokenFields } from '@/lib/google-account-sync'
import { decryptToken, isEncrypted } from '@/lib/token-crypto'
import { hasCalendarScopes, stripCalendarScopes } from '@/lib/google-calendar-scopes'
import type { Account } from 'next-auth'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'

function makeAccount(overrides: Partial<Account>): Account {
  return {
    provider: 'google',
    providerAccountId: 'gid-1',
    type: 'oidc',
    ...overrides,
  } as Account
}

describe('encryptAccountTokenFields', () => {
  it('encrypts present token fields, leaves absent/null untouched', () => {
    const out = encryptAccountTokenFields({ access_token: 'at', refresh_token: null })
    expect(isEncrypted(out.access_token as string)).toBe(true)
    expect(decryptToken(out.access_token as string)).toBe('at')
    expect(out.refresh_token).toBeNull()
  })

  it('encrypts refresh_token and leaves absent access_token untouched', () => {
    const out = encryptAccountTokenFields({ refresh_token: 'rt' })
    expect(isEncrypted(out.refresh_token as string)).toBe(true)
    expect(decryptToken(out.refresh_token as string)).toBe('rt')
    expect('access_token' in out).toBe(false)
  })
})

describe('syncGoogleAccount', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdate.mockReturnValue({ set: mockSet.mockReturnValue({ where: mockWhere }) })
  })

  it('merges scope union and keeps existing refresh_token when payload lacks one (base re-login)', async () => {
    mockFindFirst.mockResolvedValue({
      scope: `openid email profile ${EVENTS} ${FREEBUSY}`,
      refresh_token: 'v1:keep',
    })
    await syncGoogleAccount(
      makeAccount({
        access_token: 'fresh-at',
        expires_at: 1753500000,
        scope: 'openid email profile',
      }),
    )
    const setArg = mockSet.mock.calls[0]![0]
    expect(setArg.scope).toBe(`openid email profile ${EVENTS} ${FREEBUSY}`)
    expect(setArg.refresh_token).toBeUndefined() // not overwritten
    expect(decryptToken(setArg.access_token)).toBe('fresh-at')
    expect(setArg.expires_at).toBe(1753500000)
  })

  it('persists new refresh_token + calendar scopes on connect-flow sign-in', async () => {
    mockFindFirst.mockResolvedValue({ scope: 'openid email profile', refresh_token: null })
    await syncGoogleAccount(
      makeAccount({
        access_token: 'at2',
        refresh_token: 'rt2',
        expires_at: 1753500001,
        scope: `openid email profile ${OWNED}`,
      }),
    )
    const setArg = mockSet.mock.calls[0]![0]
    expect(decryptToken(setArg.refresh_token)).toBe('rt2')
    expect(setArg.scope.split(' ')).toContain(OWNED)
    expect(hasCalendarScopes(setArg.scope)).toBe(true)
  })

  it('reconnecting over an old events-only grant stores both scopes and reads as connected', async () => {
    mockFindFirst.mockResolvedValue({
      scope: `openid email profile ${EVENTS}`,
      refresh_token: 'v1:old',
    })
    // include_granted_scopes: Google may echo the earlier grant alongside the new one.
    await syncGoogleAccount(
      makeAccount({
        access_token: 'at3',
        refresh_token: 'rt3',
        scope: `openid email profile ${EVENTS} ${OWNED}`,
      }),
    )
    const setArg = mockSet.mock.calls[0]![0]
    expect(setArg.scope).toBe(`openid email profile ${EVENTS} ${OWNED}`)
    expect(hasCalendarScopes(setArg.scope)).toBe(true)
    expect(stripCalendarScopes(setArg.scope)).toBe('openid email profile')
  })

  it('writes a scope-only update when the payload carries no tokens', async () => {
    mockFindFirst.mockResolvedValue({ scope: 'openid', refresh_token: null })
    await syncGoogleAccount(makeAccount({ scope: 'openid email' }))
    const setArg = mockSet.mock.calls[0]![0]
    expect(setArg).toEqual({ scope: 'openid email' })
  })

  it('no-ops when no existing row', async () => {
    mockFindFirst.mockResolvedValue(undefined)
    await syncGoogleAccount(makeAccount({ access_token: 'x' }))
    expect(mockUpdate).not.toHaveBeenCalled()
  })
  describe('the calendar connection', () => {
    const connect = {
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: 1753500001,
      scope: `openid email profile ${OWNED}`,
    }

    it.each([
      ['with an expiry', connect, new Date(1753500001000)],
      ['without one', { ...connect, expires_at: undefined }, null],
    ])('is saved by a sign-in that granted the calendar, %s', async (_case, fields, expiresAt) => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: 'openid', refresh_token: null })
      await syncGoogleAccount(makeAccount(fields))
      expect(mockSaveConnection).toHaveBeenCalledExactlyOnceWith(
        {
          userId: 'user-1',
          provider: 'google',
          providerAccountId: 'gid-1',
          accessToken: 'at',
          refreshToken: 'rt',
          expiresAt,
          scopes: connect.scope,
        },
        { replaceAccount: true },
      )
    })

    it.each([
      ['no access token', { ...connect, access_token: undefined }],
      ['no refresh token', { ...connect, refresh_token: undefined }],
      ['no calendar scope, though the stored row has it', { ...connect, scope: 'openid' }],
      ['no scope at all', { ...connect, scope: undefined }],
    ])('is left alone by a sign-in with %s', async (_case, fields) => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: connect.scope })
      await syncGoogleAccount(makeAccount(fields))
      expect(mockSaveConnection).not.toHaveBeenCalled()
    })
  })
})
