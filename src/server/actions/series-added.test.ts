import { beforeEach, describe, expect, it, vi } from 'vitest'

// The thin wrappers of "Add to series" (cybond-specs#46): identity comes from
// the session alone, and a userId in the input reaches the core only as input,
// never as the caller.

vi.mock('@/server/session-user', () => ({ sessionUserId: vi.fn() }))
vi.mock('@/server/core/series-added', () => ({
  addToSeriesFor: vi.fn(),
  undoAddToSeriesFor: vi.fn(),
  takeOutOfSeriesFor: vi.fn(),
}))
vi.mock('@/server/core/series-added-delete', () => ({ addedAtDeleteFor: vi.fn() }))

import {
  addToSeries,
  countAddedEvents,
  takeOutOfSeries,
  undoAddToSeries,
} from '@/server/actions/series-added'
import { addToSeriesFor, takeOutOfSeriesFor, undoAddToSeriesFor } from '@/server/core/series-added'
import { addedAtDeleteFor } from '@/server/core/series-added-delete'
import { sessionUserId } from '@/server/session-user'

const SESSION_USER = 'user-session'
const UNAUTHORIZED = { error: 'Unauthorized' }

const wrappers = [
  ['addToSeries', addToSeries, addToSeriesFor],
  ['undoAddToSeries', undoAddToSeries, undoAddToSeriesFor],
  ['takeOutOfSeries', takeOutOfSeries, takeOutOfSeriesFor],
] as const

beforeEach(() => {
  vi.resetAllMocks()
})

describe('add to series actions', () => {
  it.each(wrappers)('%s calls the core with the session user only', async (_name, action, core) => {
    vi.mocked(sessionUserId).mockResolvedValue(SESSION_USER)
    vi.mocked(core).mockResolvedValue({ error: 'answered' })
    const input = { eventIds: [], userId: 'someone-else' }

    expect(await action(input)).toEqual({ error: 'answered' })
    expect(core).toHaveBeenCalledWith(SESSION_USER, input)
  })

  it.each(wrappers)(
    '%s answers the session refusal and never reaches the core',
    async (_name, action, core) => {
      vi.mocked(sessionUserId).mockResolvedValue(UNAUTHORIZED)

      expect(await action({})).toEqual(UNAUTHORIZED)
      expect(core).not.toHaveBeenCalled()
    },
  )

  it('countAddedEvents answers for the session user’s own series', async () => {
    const count = { count: 2, deletable: 1, kept: ['Race'] }
    vi.mocked(sessionUserId).mockResolvedValue(SESSION_USER)
    vi.mocked(addedAtDeleteFor).mockResolvedValue(count)

    expect(await countAddedEvents('a-series')).toEqual({ data: count })
    expect(addedAtDeleteFor).toHaveBeenCalledWith(SESSION_USER, 'a-series')
  })

  it('countAddedEvents answers the session refusal and reads nothing', async () => {
    vi.mocked(sessionUserId).mockResolvedValue(UNAUTHORIZED)

    expect(await countAddedEvents('a-series')).toEqual(UNAUTHORIZED)
    expect(addedAtDeleteFor).not.toHaveBeenCalled()
  })
})
