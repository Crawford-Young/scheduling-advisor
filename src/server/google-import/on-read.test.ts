// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The on-read sync's scheduling (cybond-specs#44): a read hands the sync to
// Next's `after()` and never waits for it, and a read outside a request scope
// (where `after()` throws) is served anyway.

const next = vi.hoisted(() => ({ after: vi.fn() }))
const runs = vi.hoisted(() => ({ syncIfStale: vi.fn() }))
const logger = vi.hoisted(() => ({ warn: vi.fn() }))

vi.mock('next/server', () => next)
vi.mock('@/server/google-import/runs', () => runs)
vi.mock('@/lib/logger', () => ({ logger }))

import { syncAfterRead } from '@/server/google-import/on-read'

const USER = 'user-a'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('syncAfterRead', () => {
  it('hands the sync to after() and returns before it runs', () => {
    expect(syncAfterRead(USER)).toBeUndefined()
    expect(next.after).toHaveBeenCalledTimes(1)
    expect(runs.syncIfStale).not.toHaveBeenCalled()
  })

  it("runs the person's stale sync when after() calls back", async () => {
    runs.syncIfStale.mockResolvedValueOnce({ kind: 'fresh' })
    syncAfterRead(USER)
    const task = next.after.mock.calls[0]![0] as () => Promise<unknown>
    await expect(task()).resolves.toEqual({ kind: 'fresh' })
    expect(runs.syncIfStale).toHaveBeenCalledWith(USER)
  })

  it('never throws when after() is unavailable: logs the class name and the read goes on', () => {
    next.after.mockImplementationOnce(() => {
      throw new TypeError('`after` was called outside a request scope')
    })
    expect(() => syncAfterRead(USER)).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: USER, errorName: 'TypeError' },
      'Could not schedule the Google sync',
    )
    expect(runs.syncIfStale).not.toHaveBeenCalled()
  })
})
