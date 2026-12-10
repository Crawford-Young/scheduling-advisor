import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series' "delete future" against the sweep on a real Postgres (#447,
// docs/agents/testing-and-qa.md, "Postgres integration tests"). The sweep
// (`generateEvents`) writes a series' occurrences in one statement guarded on
// the series row it read (#386); `deleteSeriesFor` removes the series' upcoming
// occurrences and the series row. A sweep that lands between those two removals
// must not leave its occurrences behind as one-offs (the series row's delete
// would null their `series_id`). Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import type { WriteOptions } from '@/server/core/events'
import { deleteSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '44700000-0000-4000-8000-000000000447'
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const DURATION_MIN = 30
const MS_PER_MINUTE = 60 * 1000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
/** How long the in-flight write holds its rows uncommitted. */
const IN_FLIGHT_SECONDS = 1
const POLL_MS = 20
const POLL_ATTEMPTS = 100

/** The delete batch's first statement, the series row's lock, as a LIKE pattern. */
const SERIES_ROW_LOCK = 'select "id" from "event_series"%for update'
/** The series row's own DELETE, the second of the two. */
const SERIES_ROW_DELETE = 'delete from "event_series"'
/** The sweep's write with occurrences to insert. */
const GUARDED_INSERT = 'with claimed as'

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-delete-race@example.test',
    name: 'Owner',
    username: 'pg_delete_race',
  })
})

afterEach(async () => {
  restoreFetch()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** A daily 06:00 UTC series never swept: no occurrence yet, and no mark. */
async function seedUnsweptSeries(): Promise<string> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'daily',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    .returning({ id: eventSeries.id })
  return series!.id
}

/** Every event the owner has: any left once the series is gone is an orphaned one-off. */
async function ownerEvents(): Promise<(typeof events)['$inferSelect'][]> {
  return db.select().from(events).where(eq(events.userId, OWNER))
}

/**
 * Answers once another connection's activity matches `condition` (a column
 * test on `pg_stat_activity`); throws `never` when none does in time, so a
 * race that was not played fails instead of passing.
 */
async function untilActivity(condition: SQL, never: string): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ${condition}`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(never)
}

/** Answers once a statement of the in-flight batch is sleeping: its rows are written, uncommitted. */
function untilSleeping(): Promise<void> {
  return untilActivity(
    sql`query like 'select pg_sleep(%'`,
    'the in-flight batch never reached its sleep',
  )
}

async function seriesExists(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return rows.length > 0
}

describe('"delete future" against the sweep (#447)', () => {
  it.each<[string, WriteOptions]>([
    ['the app’s delete', {}],
    ['an MCP delete (unlessFixed)', { unlessFixed: true }],
  ])(
    '%s: a sweep landed before the series row’s delete leaves no orphaned one-off',
    async (_name, options) => {
      const id = await seedUnsweptSeries()
      let swept = 0
      const sweep = justBefore(SERIES_ROW_DELETE, async () => {
        swept = await generateEvents(OWNER)
      })

      const result = await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' }, options)

      expect(sweep()).toBe(true)
      // The sweep did write: the series was there for it to claim.
      expect(swept).toBeGreaterThan(0)
      expect(result).toEqual({ data: { success: true } })
      expect(await seriesExists(id)).toBe(false)
      expect(await ownerEvents()).toEqual([])
    },
  )

  // The sweep's write in flight when the delete starts: what that one statement
  // does (UPDATE the series row, INSERT an occurrence) is held open in a batch
  // that sleeps before it commits, on its own connection. The delete must wait
  // for it on the series row, then remove its occurrence: two DELETEs, or a
  // batch that does not take the series row first, remove the occurrences
  // before the in-flight rows commit and then unlink them.
  it('a sweep in flight when the delete starts leaves no orphaned one-off', async () => {
    const id = await seedUnsweptSeries()
    const tomorrow = new Date(Date.now() + MS_PER_DAY)
    const inFlight = db.batch([
      db.update(eventSeries).set({ updatedAt: new Date() }).where(eq(eventSeries.id, id)),
      db.insert(events).values({
        userId: OWNER,
        seriesId: id,
        title: 'Morning run',
        startAt: tomorrow,
        endAt: new Date(tomorrow.getTime() + DURATION_MIN * MS_PER_MINUTE),
      }),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilSleeping()

    const deleting = deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' })
    // The delete's lock waits on the series row the in-flight write holds: the
    // race was played. A delete that started after the write committed (a slow
    // runner) never waits, and the case fails here instead of passing.
    await untilActivity(
      sql`wait_event_type = 'Lock' and query like ${SERIES_ROW_LOCK}`,
      'the delete never waited on the in-flight write',
    )
    const result = await deleting
    await inFlight

    expect(result).toEqual({ data: { success: true } })
    expect(await seriesExists(id)).toBe(false)
    expect(await ownerEvents()).toEqual([])
  })

  it('a sweep that read the series before the delete inserts nothing after it', async () => {
    const id = await seedUnsweptSeries()
    let deleted: unknown
    const del = justBefore(GUARDED_INSERT, async () => {
      deleted = await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' })
    })

    const total = await generateEvents(OWNER)

    expect(del()).toBe(true)
    expect(deleted).toEqual({ data: { success: true } })
    expect(total).toBe(0)
    expect(await seriesExists(id)).toBe(false)
    expect(await ownerEvents()).toEqual([])
  })
})
