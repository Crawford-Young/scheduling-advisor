// @vitest-environment node
import { DrizzleQueryError } from 'drizzle-orm/errors'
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

  it("runs the person's stale sync when after() calls back, with the default hold", async () => {
    runs.syncIfStale.mockResolvedValueOnce({ kind: 'fresh' })
    syncAfterRead(USER)
    const task = next.after.mock.calls[0]![0] as () => Promise<unknown>
    await expect(task()).resolves.toEqual({ kind: 'fresh' })
    // The wall clock, and the round's own default hold (`SYNC_ON_READ_HOLD_MS`).
    expect(runs.syncIfStale).toHaveBeenCalledExactlyOnceWith(USER, undefined, undefined)
  })

  // #407 review: a reader whose route lives longer passes its lifetime as the hold.
  it("passes the reader's lifetime on as the round's hold", async () => {
    const READER_LIFETIME_MS = 300_000
    syncAfterRead(USER, READER_LIFETIME_MS)
    const task = next.after.mock.calls[0]![0] as () => Promise<unknown>
    await task()
    expect(runs.syncIfStale).toHaveBeenCalledExactlyOnceWith(USER, undefined, READER_LIFETIME_MS)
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

  it("logs the driver error's class when after() throws a wrapped statement error (#661)", () => {
    next.after.mockImplementationOnce(() => {
      throw new DrizzleQueryError('select 1', [], new RangeError('driver failure'))
    })
    expect(() => syncAfterRead(USER)).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: USER, errorName: 'RangeError' },
      'Could not schedule the Google sync',
    )
  })

  it("adds a Google refusal's status and reason, never its message or URL (#656)", () => {
    const url = 'https://www.googleapis.com/calendar/v3/calendars/person@example.test/events'
    next.after.mockImplementationOnce(() => {
      throw Object.assign(new Error(`refused at ${url}`), {
        name: 'GaxiosError',
        config: { url },
        response: { status: 403, data: { error: { errors: [{ reason: 'forbidden' }] } } },
      })
    })
    expect(() => syncAfterRead(USER)).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: USER, errorName: 'GaxiosError', httpStatus: 403, googleReason: 'forbidden' },
      'Could not schedule the Google sync',
    )
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/refused|googleapis|example\.test/)
  })
})
