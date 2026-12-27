import { beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from '@/auth'
import { undoableMergesFor } from '@/server/core/series-merge'
import { getUndoableMerges } from './series-merges'

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/core/series-merge', () => ({ undoableMergesFor: vi.fn() }))

const SERIES = ['00000000-0000-4000-8000-000000000001']

beforeEach(() => {
  vi.resetAllMocks()
})

const CLOSED = new Set<string>()

describe('getUndoableMerges', () => {
  it("reads the session user's undoable merges of the series named", async () => {
    const merges = new Map([[SERIES[0]!, 'merge-1']])
    vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
    vi.mocked(undoableMergesFor).mockResolvedValue(merges)
    expect(await getUndoableMerges(SERIES, CLOSED)).toBe(merges)
    expect(undoableMergesFor).toHaveBeenCalledExactlyOnceWith('user-1', SERIES, CLOSED)
  })

  it('reads nothing without a signed-in user', async () => {
    vi.mocked(auth).mockResolvedValue(null as never)
    expect(await getUndoableMerges(SERIES, CLOSED)).toEqual(new Map())
    expect(undoableMergesFor).not.toHaveBeenCalled()
  })
})
