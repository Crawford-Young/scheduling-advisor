import { beforeEach, expect, it, vi } from 'vitest'

// Migration 0067 on a real Postgres: it lands whole, it leaves the calendar as it
// was, and it can run again.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  sessionSharingChoices,
  users,
} from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const OWNER = '93000000-0000-4000-8000-000000000671'
const SERIES = '93000000-0000-4000-8000-000000000672'
const CALENDAR = 'person@example.test'
const STATEMENTS = migrationStatements('0067_session_sharing_choices')
const HOUR_MS = 3_600_000
const WEEK_MS = 168 * HOUR_MS
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8

const FIRST = new Date(Date.now() + WEEK_MS)
const CHOICE = {
  userId: OWNER,
  seriesId: SERIES,
  originalStartAt: FIRST,
  timeZone: 'UTC',
  onRule: true,
} as const

async function seedSeries(): Promise<void> {
  await db.insert(eventSeries).values({
    id: SERIES,
    userId: OWNER,
    title: 'Class',
    freq: 'weekly',
    weekdays: [2],
    startMinutes: 540,
    durationMin: 60,
    timeZone: 'America/New_York',
  })
}

const choices = () =>
  db.select().from(sessionSharingChoices).orderBy(sessionSharingChoices.originalStartAt)

beforeEach(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-sharing-migration@example.test' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CALENDAR,
    summary: CALENDAR,
    accessRole: 'owner',
    selected: true,
  })
})

it('is one statement', () => {
  expect(STATEMENTS).toHaveLength(1)
})

it('puts the table and the column back whole, and changes nothing when it runs again', async () => {
  await seedSeries()
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: 'series',
    kind: 'series',
    etag: 'etag',
    seriesId: SERIES,
  })
  // Shares less than its series, and stays without a stored choice.
  await db.insert(events).values({
    userId: OWNER,
    seriesId: SERIES,
    title: 'Class',
    startAt: FIRST,
    endAt: new Date(FIRST.getTime() + HOUR_MS),
    visibility: 'private',
  })
  await db.execute(sql`DROP TABLE session_sharing_choices`)
  await db.execute(sql`ALTER TABLE events DROP COLUMN moved_from_at`)

  await runStatements(STATEMENTS)
  expect(await choices()).toEqual([])
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM pg_indexes WHERE tablename = 'session_sharing_choices') AS indexes,
      (SELECT count(*)::int FROM pg_constraint
        WHERE conrelid = 'session_sharing_choices'::regclass AND contype IN ('c', 'f', 'p')) AS constraints,
      (SELECT data_type FROM information_schema.columns
        WHERE table_name = 'events' AND column_name = 'moved_from_at') AS moved_from_at`)
  expect(rows[0]).toEqual({
    indexes: 3,
    constraints: 7,
    moved_from_at: 'timestamp with time zone',
  })

  const [choice] = await db
    .insert(sessionSharingChoices)
    .values({ ...CHOICE, visibility: 'private' })
    .returning()
  await runStatements(STATEMENTS)
  expect(await choices()).toEqual([choice])
  expect(await db.select().from(events)).toMatchObject([{ movedFromAt: null }])
})

it('holds one choice per session, with at least one part, and goes with its series', async () => {
  await seedSeries()
  await expect(db.insert(sessionSharingChoices).values(CHOICE)).rejects.toThrow()
  await db.insert(sessionSharingChoices).values({ ...CHOICE, locationHidden: true })
  await expect(
    db.insert(sessionSharingChoices).values({ ...CHOICE, visibility: 'busy' }),
  ).rejects.toThrow()
  await db.delete(eventSeries).where(eq(eventSeries.id, SERIES))
  expect(await choices()).toEqual([])
})

it('gives up on a lock it cannot get, and leaves nothing behind', async () => {
  const table = sql`SELECT to_regclass('session_sharing_choices') AS found`
  await db.execute(sql`DROP TABLE session_sharing_choices`)
  const blocker = db.batch([
    db.execute(sql`LOCK TABLE users IN ROW EXCLUSIVE MODE`),
    db.execute(sql.raw(`SELECT pg_sleep(${BLOCKING_SECONDS})`)),
  ])
  await expect
    .poll(async () => {
      const { rows } = await db.execute(
        sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep'`,
      )
      return rows.length
    })
    .toBe(1)
  const LOCK_NOT_AVAILABLE = '55P03'
  await expect(runStatements(STATEMENTS)).rejects.toMatchObject({
    cause: { code: LOCK_NOT_AVAILABLE },
  })
  expect((await db.execute(table)).rows).toEqual([{ found: null }])
  await blocker
  await runStatements(STATEMENTS)
  expect(await choices()).toEqual([])
})
