// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hourly Google import sync (cybond-specs#44): the scheduled task runs one
// round over the due calendars and logs its tally, only counts. The schedule
// itself is Trigger.dev's; this pins the id, the cadence and what the run does.

const syncDueCalendars = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ info: vi.fn() }))
const task = vi.hoisted(() => vi.fn((config: unknown) => config))

vi.mock('@trigger.dev/sdk/v3', () => ({ schedules: { task } }))
vi.mock('@/server/google-import/runs', () => ({ syncDueCalendars }))
vi.mock('@/lib/logger', () => ({ logger }))

import { SYNC_INTERVAL_MINUTES } from '@/lib/google-import'
import { googleImportSyncJob } from './google-import-sync'

interface ScheduledTask {
  readonly id: string
  readonly cron: string
  readonly run: () => Promise<void>
}

const job = googleImportSyncJob as unknown as ScheduledTask
const MINUTES_PER_HOUR = 60

beforeEach(() => {
  vi.clearAllMocks()
})

describe('googleImportSyncJob', () => {
  it('is the hourly google-import-sync schedule', () => {
    expect(SYNC_INTERVAL_MINUTES).toBe(MINUTES_PER_HOUR)
    expect(job.id).toBe('google-import-sync')
    expect(job.cron).toBe('20 * * * *')
  })

  it('runs one round and logs its tally', async () => {
    const tally = { synced: 3, failed: 1, skipped: 2, lostLease: 0 }
    syncDueCalendars.mockResolvedValueOnce(tally)
    await job.run()
    expect(syncDueCalendars).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith({ tally }, 'Synced Google calendars')
  })

  it('lets a failed read throw so Trigger.dev records and retries the run', async () => {
    syncDueCalendars.mockRejectedValueOnce(new Error('db down'))
    await expect(job.run()).rejects.toThrow('db down')
    expect(logger.info).not.toHaveBeenCalled()
  })
})
