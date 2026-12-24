// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { endStoredGrant, readGoogleGrants } = vi.hoisted(() => ({
  endStoredGrant: vi.fn(),
  readGoogleGrants: vi.fn(),
}))
vi.mock('@/server/connections/google-revoke', () => ({ endStoredGrant }))
vi.mock('@/server/connections/store', () => ({ readGoogleGrants }))
const { error } = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error } }))

import { prepareGoogleRevoke } from '@/server/account-delete/google'

const USER = 'user-1'
const NOTICE =
  "Google may still list Cybond. To remove it, open your Google Account's third-party access."
const CALENDAR = { providerAccountId: 'google-1', token: 'stored-1' }
const SIGN_IN_ONLY = { providerAccountId: 'google-2', token: 'stored-2' }

/** Both halves in a row, as around the deletion. */
async function endGoogleAccess(): Promise<string | undefined> {
  const revoke = await prepareGoogleRevoke(USER)
  return revoke()
}

beforeEach(() => {
  error.mockReset()
  endStoredGrant.mockReset().mockResolvedValue('ended')
  readGoogleGrants.mockReset().mockResolvedValue([CALENDAR])
})

describe('prepareGoogleRevoke', () => {
  it('reads first, and ends nothing until it is told to', async () => {
    const revoke = await prepareGoogleRevoke(USER)
    expect(readGoogleGrants).toHaveBeenCalledExactlyOnceWith(USER)
    expect(endStoredGrant).not.toHaveBeenCalled()
    readGoogleGrants.mockRejectedValue(new Error('the rows are gone'))
    await expect(revoke()).resolves.toBeUndefined()
    expect(endStoredGrant).toHaveBeenCalledExactlyOnceWith(USER, CALENDAR)
  })

  it('tells the person when Google may still have it', async () => {
    endStoredGrant.mockResolvedValue('left')
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
  })

  it('says nothing when someone else uses that Google account', async () => {
    endStoredGrant.mockResolvedValue('in-use')
    await expect(endGoogleAccess()).resolves.toBeUndefined()
  })

  it('gives the notice, and does not throw, when the revoke throws', async () => {
    readGoogleGrants.mockResolvedValue([CALENDAR, SIGN_IN_ONLY])
    endStoredGrant.mockRejectedValueOnce(new TypeError('bad token stored-1'))
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    expect(endStoredGrant).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { userId: USER, errorName: 'TypeError' },
      expect.any(String),
    )
  })

  it('asks nothing and says nothing with no grant', async () => {
    readGoogleGrants.mockResolvedValue([])
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(endStoredGrant).not.toHaveBeenCalled()
  })

  it.each([
    ['the calendar', ['left', 'ended']],
    ['a plain sign-in', ['ended', 'left']],
  ])('ends every grant of the person, and speaks when %s was left', async (_case, ends) => {
    readGoogleGrants.mockResolvedValue([CALENDAR, SIGN_IN_ONLY])
    for (const end of ends) endStoredGrant.mockResolvedValueOnce(end)
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    expect(endStoredGrant.mock.calls).toEqual([
      [USER, CALENDAR],
      [USER, SIGN_IN_ONLY],
    ])
  })
})
