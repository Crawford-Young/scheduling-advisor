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

const mockTake = vi.hoisted(() => vi.fn())
const mockConnection = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeSignInCalendar: mockTake,
  getConnection: mockConnection,
}))
const mockEnd = vi.hoisted(() => vi.fn())
vi.mock('@/server/connections/google-revoke', () => ({ endStoredGrant: mockEnd }))

import { syncGoogleAccount, encryptAccountTokenFields } from '@/lib/google-account-sync'
import { decryptToken, isEncrypted } from '@/lib/token-crypto'
import { hasCalendarScopes, stripCalendarScopes } from '@/lib/google-calendar-scopes'
import type { Account } from 'next-auth'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'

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
    mockConnection.mockResolvedValue(null)
  })

  it('keeps the refresh token when a sign-in brings none', async () => {
    mockFindFirst.mockResolvedValue({ scope: 'openid email', refresh_token: 'v1:keep' })
    await syncGoogleAccount(
      makeAccount({ access_token: 'fresh-at', expires_at: 1753500000, scope: 'openid profile' }),
    )
    const setArg = mockSet.mock.calls[0]![0]
    expect(setArg.scope).toBe('openid email profile')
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

  describe('the calendar', () => {
    const connect = {
      access_token: 'at',
      refresh_token: 'rt',
      scope: `openid email profile ${OWNED}`,
    }

    // Read before the write, which can make the sign-in look like the one in use.
    it.each([
      ['none', null, null],
      ['another', { providerAccountId: 'g-2' }, 'g-2'],
    ])('becomes the one in use when the sign-in granted it, after %s', async (_case, had, was) => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: 'openid', refresh_token: null })
      mockConnection.mockResolvedValue(had)
      await syncGoogleAccount(makeAccount(connect))
      expect(mockTake).toHaveBeenCalledExactlyOnceWith('user-1', 'gid-1', was)
      expect(mockConnection).toHaveBeenCalledExactlyOnceWith('user-1', 'google')
      expect(mockConnection.mock.invocationCallOrder[0]!).toBeLessThan(
        mockUpdate.mock.invocationCallOrder[0]!,
      )
      expect(mockTake.mock.invocationCallOrder[0]!).toBeGreaterThan(
        mockWhere.mock.invocationCallOrder[0]!,
      )
    })

    it.each([
      [
        'ends the grant of the connection it replaced',
        { providerAccountId: 'g-2', token: 'v1' },
        1,
      ],
      ['ends nothing when it replaced none', null, 0],
    ])('%s', async (_case, dropped, ended) => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: 'openid', refresh_token: null })
      mockTake.mockResolvedValue(dropped)
      await syncGoogleAccount(makeAccount(connect))
      expect(mockEnd).toHaveBeenCalledTimes(ended)
      if (dropped) expect(mockEnd).toHaveBeenCalledWith('user-1', dropped)
    })

    it('is not taken when the sign-in brought no refresh token', async () => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: 'openid', refresh_token: null })
      await syncGoogleAccount(makeAccount({ ...connect, refresh_token: undefined }))
      expect(mockTake).not.toHaveBeenCalled()
    })

    it.each([
      ['without it', 'openid email profile'],
      ['with no scopes', undefined],
    ])('keeps its own tokens through a sign-in %s', async (_case, scope) => {
      mockFindFirst.mockResolvedValue({ userId: 'user-1', scope: connect.scope })
      await syncGoogleAccount(makeAccount({ ...connect, scope }))
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockTake).not.toHaveBeenCalled()
    })
  })
})
