// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { endStoredGrant, readGoogleGrants } = vi.hoisted(() => ({
  endStoredGrant: vi.fn(),
  readGoogleGrants: vi.fn(),
}))
vi.mock('@/server/connections/google-revoke', () => ({ endStoredGrant }))
vi.mock('@/server/connections/store', () => ({ readGoogleGrants }))

import { prepareGoogleRevoke } from '@/server/account-delete/google'

const USER = 'user-1'
const NOTICE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."
const CALENDAR = { providerAccountId: 'google-1', token: 'stored-1', hasCalendar: true }
const SIGN_IN_ONLY = { providerAccountId: 'google-2', token: 'stored-2', hasCalendar: false }

/** Both halves in a row, as around the deletion. */
async function endGoogleAccess(): Promise<string | undefined> {
  const revoke = await prepareGoogleRevoke(USER)
  return revoke()
}

beforeEach(() => {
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

  it('tells a person with a calendar when Google may still have it', async () => {
    endStoredGrant.mockResolvedValue('left')
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
  })

  it('says nothing when someone else uses that Google account', async () => {
    endStoredGrant.mockResolvedValue('in-use')
    await expect(endGoogleAccess()).resolves.toBeUndefined()
  })

  it('ends a plain sign-in too, and never names a calendar for it', async () => {
    readGoogleGrants.mockResolvedValue([SIGN_IN_ONLY])
    endStoredGrant.mockResolvedValue('left')
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(endStoredGrant).toHaveBeenCalledExactlyOnceWith(USER, SIGN_IN_ONLY)
  })

  it('asks nothing and says nothing with no grant', async () => {
    readGoogleGrants.mockResolvedValue([])
    await expect(endGoogleAccess()).resolves.toBeUndefined()
    expect(endStoredGrant).not.toHaveBeenCalled()
  })

  it('ends every grant of the person, and speaks for the calendar that was left', async () => {
    readGoogleGrants.mockResolvedValue([SIGN_IN_ONLY, CALENDAR])
    endStoredGrant.mockResolvedValueOnce('ended').mockResolvedValueOnce('left')
    await expect(endGoogleAccess()).resolves.toBe(NOTICE)
    expect(endStoredGrant.mock.calls).toEqual([
      [USER, SIGN_IN_ONLY],
      [USER, CALENDAR],
    ])
  })
})
