// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { endStoredGrant, readGoogleGrants } = vi.hoisted(() => ({
  endStoredGrant: vi.fn(),
  readGoogleGrants: vi.fn(),
}))
vi.mock('@/server/connections/google-revoke', () => ({ endStoredGrant }))
vi.mock('@/server/connections/store', () => ({ readGoogleGrants }))
const { error, warn } = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error, warn } }))

const { after } = vi.hoisted(() => ({ after: vi.fn() }))
vi.mock('next/server', () => ({ after }))

import { GOOGLE_REVOKE_LIMIT_MS, prepareGoogleRevoke } from '@/server/account-delete/google'

const USER = 'user-1'
const NOTICE =
  "Google may still list Cybond. To remove it, open your Google Account's third-party access."
const CALENDAR = { providerAccountId: 'google-1', tokens: [{ token: 'stored-1' }] }
const SIGN_IN_ONLY = { providerAccountId: 'google-2', tokens: [{ token: 'stored-2' }] }

/** Both halves in a row, as around the deletion. */
async function endGoogleAccess(): Promise<string | undefined> {
  const revoke = await prepareGoogleRevoke(USER)
  return revoke()
}

beforeEach(() => {
  after.mockReset()
  error.mockReset()
  endStoredGrant.mockReset().mockResolvedValue('ended')
  readGoogleGrants.mockReset().mockResolvedValue([CALENDAR])
})

afterEach(() => {
  vi.useRealTimers()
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

  describe('when Google takes too long', () => {
    // Billing may have used half of the page's 60 s before this.
    async function outlastTheLimit(): Promise<(end: 'ended') => void> {
      vi.useFakeTimers()
      readGoogleGrants.mockResolvedValue([CALENDAR, SIGN_IN_ONLY])
      let finish: (end: 'ended') => void = () => undefined
      endStoredGrant.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      const ending = endGoogleAccess()
      await vi.advanceTimersByTimeAsync(GOOGLE_REVOKE_LIMIT_MS)
      await expect(ending).resolves.toBe(NOTICE)
      return finish
    }

    it('gives up in time, and says it may be left', async () => {
      await outlastTheLimit()
      expect(warn).toHaveBeenCalledOnce()
    })

    it('hands over what is still running, so it can finish after the answer', async () => {
      const finish = await outlastTheLimit()
      expect(after).toHaveBeenCalledOnce()
      const [handedOver] = after.mock.calls[0] as [Promise<unknown>]
      finish('ended')
      await expect(handedOver).resolves.toEqual(['ended', 'ended'])
    })

    it('still answers where nothing can be handed over', async () => {
      after.mockImplementation(() => {
        throw new Error('outside a request scope')
      })
      await outlastTheLimit()
      expect(warn).toHaveBeenCalledTimes(2)
    })
  })

  it('hands nothing over when Google answers in time', async () => {
    await endGoogleAccess()
    expect(after).not.toHaveBeenCalled()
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
