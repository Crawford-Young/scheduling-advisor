// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { readGoogleToken, revokeGoogleGrant, findAccounts } = vi.hoisted(() => ({
  readGoogleToken: vi.fn(),
  revokeGoogleGrant: vi.fn(),
  findAccounts: vi.fn(),
}))
vi.mock('@/server/google-revoke', () => ({ readGoogleToken, revokeGoogleGrant }))
vi.mock('@/db', () => ({ db: { query: { accounts: { findMany: findAccounts } } } }))

import { CALENDAR_CONNECT_SCOPE, LEGACY_CALENDAR_SCOPES } from '@/lib/google-calendar-scopes'
import { GOOGLE_REVOKE_TIMEOUT_MS, prepareGoogleRevoke } from '@/server/account-delete/google'

const USER = 'user-1'
const LIMIT = { timeoutMs: GOOGLE_REVOKE_TIMEOUT_MS }
const NOTICE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."
const SIGN_IN_ONLY = { refresh_token: null, access_token: 'access', scope: 'openid email profile' }
const CALENDAR = { refresh_token: 'refresh', access_token: 'access', scope: CALENDAR_CONNECT_SCOPE }

/** Both halves in a row, as around the deletion. */
async function endGoogleAccess(): Promise<string | undefined> {
  const revoke = await prepareGoogleRevoke(USER)
  return revoke()
}

beforeEach(() => {
  readGoogleToken.mockReset().mockImplementation((_, stored: string) => `plain-${stored}`)
  revokeGoogleGrant.mockReset().mockResolvedValue(true)
  findAccounts.mockReset().mockResolvedValue([CALENDAR])
})

describe('prepareGoogleRevoke', () => {
  it('reads and decrypts first, and sends Google nothing until it is told to', async () => {
    const revoke = await prepareGoogleRevoke(USER)
    expect(readGoogleToken).toHaveBeenCalledExactlyOnceWith(USER, 'refresh')
    expect(revokeGoogleGrant).not.toHaveBeenCalled()
    findAccounts.mockRejectedValue(new Error('the rows are gone'))
    await expect(revoke()).resolves.toBeUndefined()
    expect(readGoogleToken).toHaveBeenCalledOnce()
    expect(revokeGoogleGrant).toHaveBeenCalledOnce()
  })

  it('treats a token that cannot be decrypted as a failed revoke', async () => {
    readGoogleToken.mockReturnValue(null)
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    findAccounts.mockResolvedValue([SIGN_IN_ONLY])
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(revokeGoogleGrant).not.toHaveBeenCalled()
  })

  it('gives the notice, and does not throw, when the revoke throws', async () => {
    revokeGoogleGrant.mockRejectedValue(new Error('unexpected'))
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
  })

  it('revokes with the refresh token and has nothing to say when Google agrees', async () => {
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(revokeGoogleGrant).toHaveBeenCalledExactlyOnceWith(USER, 'plain-refresh', LIMIT)
  })

  it('takes the access token only when there is no refresh token', async () => {
    findAccounts.mockResolvedValue([{ ...CALENDAR, refresh_token: null }])
    await endGoogleAccess()
    expect(revokeGoogleGrant).toHaveBeenCalledExactlyOnceWith(USER, 'plain-access', LIMIT)
  })

  it('tells a person with a linked calendar when Google did not confirm it', async () => {
    revokeGoogleGrant.mockResolvedValue(false)
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
  })

  it.each([...LEGACY_CALENDAR_SCOPES, 'https://www.googleapis.com/auth/calendar'])(
    'counts an earlier connection with %s as a linked calendar',
    async (scope) => {
      findAccounts.mockResolvedValue([{ ...CALENDAR, scope: `openid ${scope}` }])
      revokeGoogleGrant.mockResolvedValue(false)
      await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    },
  )

  it.each(['openid email profile', null])(
    'revokes a sign-in without a calendar (scope %s), and never names one',
    async (scope) => {
      findAccounts.mockResolvedValue([{ ...SIGN_IN_ONLY, scope }])
      revokeGoogleGrant.mockResolvedValue(false)
      await expect(endGoogleAccess()).resolves.toBeUndefined()
      expect(revokeGoogleGrant).toHaveBeenCalledExactlyOnceWith(USER, 'plain-access', LIMIT)
    },
  )

  it.each([
    ['no Google account', []],
    ['no stored token', [{ ...CALENDAR, refresh_token: null, access_token: null }]],
  ])('asks nothing and says nothing with %s', async (_, rows) => {
    findAccounts.mockResolvedValue(rows)
    revokeGoogleGrant.mockResolvedValue(false)
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(revokeGoogleGrant).not.toHaveBeenCalled()
  })

  it('asks for every Google account of the person, and speaks when one failed', async () => {
    findAccounts.mockResolvedValue([CALENDAR, { ...CALENDAR, refresh_token: 'other' }])
    revokeGoogleGrant.mockResolvedValueOnce(false)
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    expect(revokeGoogleGrant.mock.calls).toEqual([
      [USER, 'plain-refresh', LIMIT],
      [USER, 'plain-other', LIMIT],
    ])
  })
})
