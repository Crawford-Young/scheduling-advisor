// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily OAuth clean-up (design §3): the scheduled task calls the store's
// one-statement sweep and logs its counts. The schedule itself is Trigger.dev's;
// this pins the id, the cadence and what the run does.

const sweep = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn() }))
const task = vi.hoisted(() => vi.fn((config: unknown) => config))

vi.mock('@trigger.dev/sdk/v3', () => ({ schedules: { task } }))
vi.mock('@/server/oauth/store', () => ({ sweep }))
vi.mock('@/lib/logger', () => ({ logger }))

import { oauthSweepJob } from './oauth-sweep'

interface ScheduledTask {
  readonly id: string
  readonly cron: string
  readonly run: () => Promise<void>
}

const job = oauthSweepJob as unknown as ScheduledTask

beforeEach(() => {
  vi.clearAllMocks()
})

describe('oauthSweepJob', () => {
  it('is the daily oauth-sweep schedule', () => {
    expect(job.id).toBe('oauth-sweep')
    expect(job.cron).toBe('30 3 * * *')
  })

  it('runs the store sweep once and logs its counts', async () => {
    const counts = { codes: 1, tokens: 2, grants: 3, clients: 4, audit: 5 }
    sweep.mockResolvedValueOnce(counts)
    await job.run()
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith({ counts }, 'Swept expired OAuth rows')
  })

  it('lets a failed sweep throw so Trigger.dev records and retries the run', async () => {
    sweep.mockRejectedValueOnce(new Error('db down'))
    await expect(job.run()).rejects.toThrow('db down')
    expect(logger.info).not.toHaveBeenCalled()
  })
})
