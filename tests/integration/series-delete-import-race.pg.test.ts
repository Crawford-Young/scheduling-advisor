import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series' "delete future" against an import sync on the same imported series
// on a real Postgres (#494, #506, docs/agents/google-import.md,
// docs/agents/testing-and-qa.md, "Postgres integration tests"). The sync's one
// batch locks event rows (an UPDATE), then inserts a link carrying `series_id`,
// whose FK takes a KEY SHARE on the series row. The delete's batch locks the
// series row first (`for update`), then needs the same event rows: each waits
// on the other, a deadlock. Postgres aborts one; the delete must be the one,
// and `deleteSeriesFor` must answer SERIES_DELETE_FAILED rather than throw
// (the catch #505 added). Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { SERIES_DELETE_FAILED } from '@/lib/schemas/event-bulk'
import { deleteSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '50600000-0000-4000-8000-000000000506'
const CALENDAR = 'import-race@example.test'
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const DURATION_MIN = 30
const MS_PER_MINUTE = 60 * 1000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
const POLL_MS = 20
const POLL_ATTEMPTS = 100
/**
 * Which side Postgres aborts is decided by the timers, not by chance: the side
 * whose `deadlock_timeout` runs out first runs the detector and aborts ITSELF.
 * The delete's connection keeps the server's default (1s) and starts waiting
 * first; the sync stand-in raises its own to this, so the delete is always the
 * victim. (A superuser setting, as the e2e database's user is.)
 */
const SYNC_DEADLOCK_TIMEOUT = '10s'
/** How long the stand-in waits for the delete to block before it gives up. */
const BLOCKED_WAIT_SECONDS = 15

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-delete-import-race@example.test',
    name: 'Owner',
    username: 'pg_delete_import_race',
  })
})

afterEach(async () => {
  await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** An imported series with one upcoming occurrence, and the calendar it came from. */
async function seedImportedSeries(): Promise<string> {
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
  const id = series!.id
  const tomorrow = new Date(Date.now() + MS_PER_DAY)
  await db.insert(events).values({
    userId: OWNER,
    seriesId: id,
    title: 'Morning run',
    startAt: tomorrow,
    endAt: new Date(tomorrow.getTime() + DURATION_MIN * MS_PER_MINUTE),
  })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CALENDAR,
    summary: 'Import race',
    accessRole: 'owner',
    selected: true,
  })
  return id
}

/**
 * The sync's one batch, built by hand: UPDATE the series' events, wait (inside
 * Postgres) until the delete's DELETE of those events is blocked on a lock,
 * then INSERT the series' link. Raises when no delete ever blocks, so a race
 * that was not played fails instead of passing.
 */
function syncStandIn(seriesId: string): Promise<unknown> {
  return db.batch([
    db.execute(sql`select set_config('deadlock_timeout', ${SYNC_DEADLOCK_TIMEOUT}, true)`),
    db.update(events).set({ title: 'Morning run (synced)' }).where(eq(events.seriesId, seriesId)),
    db.execute(
      sql.raw(`do $$
        declare waited integer := 0;
        begin
          while not exists (
            select 1 from pg_stat_activity
            where wait_event_type = 'Lock' and ltrim(query) like 'delete from "events"%'
          ) loop
            -- pg_stat_activity is read once per transaction unless the snapshot is cleared.
            perform pg_stat_clear_snapshot();
            perform pg_sleep(0.02);
            waited := waited + 1;
            if waited > ${BLOCKED_WAIT_SECONDS * 50} then
              raise exception 'the delete never blocked on the sync';
            end if;
          end loop;
        end $$`),
    ),
    db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CALENDAR,
      googleEventId: 'master-1',
      kind: 'series',
      seriesId,
      etag: '"1"',
    }),
  ])
}

/** Answers once the sync stand-in's statement is the one running (its UPDATE has landed). */
async function untilSyncWaiting(): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ltrim(query) like 'do $$%' and state = 'active'`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error('the sync stand-in never reached its wait')
}

describe('"delete future" against an import sync on the same series (#494)', () => {
  it('a deadlock aborts the delete, which answers SERIES_DELETE_FAILED; the sync commits', async () => {
    const id = await seedImportedSeries()
    const syncing = syncStandIn(id)
    await untilSyncWaiting()

    const result = await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' })
    await syncing

    expect(result).toEqual({ error: SERIES_DELETE_FAILED })
    // The delete rolled back whole: the series and its occurrence are there,
    // and the sync's writes landed.
    const remaining = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(remaining).toHaveLength(1)
    const occurrences = await db.select().from(events).where(eq(events.seriesId, id))
    expect(occurrences.map((row) => row.title)).toEqual(['Morning run (synced)'])
    const links = await db
      .select({ seriesId: googleEventLinks.seriesId })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.userId, OWNER))
    expect(links).toEqual([{ seriesId: id }])
  })
})
