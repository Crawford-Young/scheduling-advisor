import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/core/series-opened-count', () => ({ countOpenedSessionsFor: vi.fn() }))

import { auth } from '@/auth'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'
import { countOpenedSessions } from './opened-count'

const INPUT = { seriesId: 'series-1', userId: 'someone-else' }

describe('countOpenedSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('counts for the session user, whoever the input names', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-1' } } as never)
    vi.mocked(countOpenedSessionsFor).mockResolvedValueOnce({ data: { count: 3 } })

    expect(await countOpenedSessions(INPUT)).toEqual({ data: { count: 3 } })
    expect(countOpenedSessionsFor).toHaveBeenCalledExactlyOnceWith('user-1', INPUT)
  })

  it.each([null, { user: {} }])('refuses without a session user: %j', async (session) => {
    vi.mocked(auth).mockResolvedValueOnce(session as never)

    expect(await countOpenedSessions(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(countOpenedSessionsFor).not.toHaveBeenCalled()
  })
})
