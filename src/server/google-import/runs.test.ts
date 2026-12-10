// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The rounds of calendar syncs (cybond-specs#44): the hourly job's stalest
// selected calendars of connected people, and one person's "Sync now". The
// reads go through a real drizzle query builder on the pg-proxy driver, as
// sync.test.ts does; the one-calendar engine is mocked.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  rows: [] as unknown[][],
}))
const engine = vi.hoisted(() => ({ syncGoogleCalendar: vi.fn() }))
const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }))

vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/server/google-import/sync', () => engine)
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import {
  MAX_SCHEDULED_SYNCS,
  MAX_SYNC_NOW_CALENDARS,
  syncDueCalendars,
  syncUserCalendars,
} from '@/server/google-import/runs'

const USER = 'user-a'
const OTHER = 'user-b'
const CAL = 'person@example.com'
const WORK = 'work-calendar-id'
const T1 = new Date('2027-01-05T12:00:00Z')
const T2 = new Date('2027-01-05T12:01:00Z')
const T3 = new Date('2027-01-05T12:02:00Z')
const T4 = new Date('2027-01-05T12:03:00Z')

/** A clock that reads one instant per call, so each calendar gets its own `now`. */
function clockOf(...instants: Date[]): () => Date {
  let next = 0
  return () => instants[next++]!
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.rows = []
})

describe('syncDueCalendars', () => {
  it('reads the stalest healthy, then failing, selected calendars of people with a grant, bounded', async () => {
    await syncDueCalendars(clockOf())
    expect(proxy.calls).toHaveLength(1)
    const [read] = proxy.calls
    expect(read!.sql).toContain('from "google_import_calendars"')
    expect(read!.sql).toContain('"google_import_calendars"."selected" = $1')
    expect(read!.sql).toMatch(
      /exists \(select .* from "accounts" where \("accounts"\."user_id" = "google_import_calendars"\."user_id" and "accounts"\."provider" = \$\d+ and "accounts"\."refresh_token" is not null\)\)/,
    )
    // Healthy calendars first, so a calendar that keeps failing never starves them.
    expect(read!.sql).toContain(
      'order by "google_import_calendars"."last_error" is not null, "google_import_calendars"."last_synced_at" asc nulls first',
    )
    expect(read!.params).toEqual([true, 'google', MAX_SCHEDULED_SYNCS])
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it('syncs each due calendar in turn, each at its own now, and tallies the outcomes', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
      [OTHER, CAL],
      [OTHER, WORK],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'failed', error: 'list:Error' })
      .mockResolvedValueOnce({ kind: 'skipped' })
      .mockResolvedValueOnce({ kind: 'lost-lease' })
    const tally = await syncDueCalendars(clockOf(T1, T2, T3, T4))
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, T1],
      [USER, WORK, T2],
      [OTHER, CAL, T3],
      [OTHER, WORK, T4],
    ])
    expect(tally).toEqual({ synced: 1, failed: 1, skipped: 1, lostLease: 1 })
  })

  it('never starts a calendar before the previous one finished', async () => {
    proxy.rows = [
      [USER, CAL],
      [OTHER, CAL],
    ]
    let running = 0
    let most = 0
    engine.syncGoogleCalendar.mockImplementation(async () => {
      running += 1
      most = Math.max(most, running)
      await new Promise((resolve) => setTimeout(resolve, 1))
      running -= 1
      return { kind: 'synced', summary: {} }
    })
    await syncDueCalendars(clockOf(T1, T2))
    expect(most).toBe(1)
  })

  it('counts a run that threw as failed, logs no calendar id, and goes on', async () => {
    proxy.rows = [
      [USER, CAL],
      [OTHER, CAL],
    ]
    engine.syncGoogleCalendar
      .mockRejectedValueOnce(Object.assign(new Error(`claim failed for ${CAL}`), { name: 'X' }))
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
    const tally = await syncDueCalendars(clockOf(T1, T2))
    expect(tally).toEqual({ synced: 1, failed: 1, skipped: 0, lostLease: 0 })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'X' },
      'Google calendar sync threw',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it('defaults to the wall clock', async () => {
    proxy.rows = [[USER, CAL]]
    engine.syncGoogleCalendar.mockResolvedValueOnce({ kind: 'skipped' })
    const before = Date.now()
    await syncDueCalendars()
    const now = engine.syncGoogleCalendar.mock.calls[0]![2] as Date
    expect(now.getTime()).toBeGreaterThanOrEqual(before)
    expect(now.getTime()).toBeLessThanOrEqual(Date.now())
  })
})

describe('syncUserCalendars', () => {
  it("reads only the person's selected calendars, primary first, bounded", async () => {
    await syncUserCalendars(USER, clockOf())
    const [read] = proxy.calls
    expect(read!.sql).toContain('from "google_import_calendars"')
    expect(read!.sql).toContain(
      'where ("google_import_calendars"."user_id" = $1 and "google_import_calendars"."selected" = $2)',
    )
    expect(read!.sql).toContain(
      'order by "google_import_calendars"."is_primary" desc, "google_import_calendars"."calendar_id"',
    )
    expect(read!.params).toEqual([USER, true, MAX_SYNC_NOW_CALENDARS])
  })

  it("syncs each of the person's calendars and returns the tally", async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
    const tally = await syncUserCalendars(USER, clockOf(T1, T2))
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, T1],
      [USER, WORK, T2],
    ])
    expect(tally).toEqual({ synced: 2, failed: 0, skipped: 0, lostLease: 0 })
  })

  it('returns an empty tally when nothing is selected', async () => {
    expect(await syncUserCalendars(USER)).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      lostLease: 0,
    })
  })
})
