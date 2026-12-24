import { beforeEach, describe, expect, it, vi } from 'vitest'

// The merge's thin wrappers (cybond-specs#57): identity comes from the session
// alone, and a userId in the input reaches the core only as input, never as
// the caller.

vi.mock('@/server/session-user', () => ({ sessionUserId: vi.fn() }))
vi.mock('@/server/core/series-merge', () => ({
  previewSeriesMergeFor: vi.fn(),
  mergeSeriesFor: vi.fn(),
  undoSeriesMergeFor: vi.fn(),
}))

import { mergeSeries, previewSeriesMerge, undoSeriesMerge } from '@/server/actions/series-merge'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { sessionUserId } from '@/server/session-user'

const SESSION_USER = 'user-session'
const UNAUTHORIZED = { error: 'Unauthorized' }

const wrappers = [
  ['previewSeriesMerge', previewSeriesMerge, previewSeriesMergeFor],
  ['mergeSeries', mergeSeries, mergeSeriesFor],
  ['undoSeriesMerge', undoSeriesMerge, undoSeriesMergeFor],
] as const

beforeEach(() => {
  vi.resetAllMocks()
})

describe('series merge actions', () => {
  it.each(wrappers)('%s calls the core with the session user only', async (_name, action, core) => {
    vi.mocked(sessionUserId).mockResolvedValue(SESSION_USER)
    vi.mocked(core).mockResolvedValue({ error: 'answered' })
    const input = { seriesIds: [], userId: 'someone-else' }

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
})
