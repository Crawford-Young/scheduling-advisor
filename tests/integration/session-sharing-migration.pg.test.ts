import { beforeEach, expect, it, vi } from 'vitest'

// Migration 0067 on a real Postgres: it lands whole, it can run again, and it
// writes a choice for each coming session that shares less than its series.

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
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { DESELECTED_ETAG } from '@/lib/google-import'
import { RDATE_ETAG } from '@/server/google-import/plan'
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
const FIRST = Math.ceil(Date.now() / WEEK_MS + 1) * WEEK_MS
const at = (week: number): Date => new Date(FIRST + week * WEEK_MS)
const note = (shared: boolean): DetailBlock => ({
  id: 'n1',
  kind: 'note',
  text: 'Bring it',
  shared,
})

type Row = Partial<typeof events.$inferInsert>
const OPEN = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: true,
  details: [note(true)],
} as const
const SHARES_NOTHING = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  details: [note(false)],
} as const

async function seedSeries(values: Partial<typeof eventSeries.$inferInsert> = {}): Promise<void> {
  await db.insert(eventSeries).values({
    id: SERIES,
    userId: OWNER,
    title: 'Class',
    freq: 'weekly',
    weekdays: [2],
    startMinutes: 540,
    durationMin: 60,
    timeZone: 'America/New_York',
    ...OPEN,
    ...values,
  })
}

const link = (values: Partial<typeof googleEventLinks.$inferInsert>) =>
  db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: crypto.randomUUID(),
    kind: 'series',
    etag: 'etag',
    ...values,
  })

async function seedSession(startAt: Date, values: Row = {}): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId: SERIES,
      title: 'Class',
      startAt,
      endAt: new Date(startAt.getTime() + HOUR_MS),
      ...OPEN,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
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
  await link({ seriesId: SERIES })
  await seedSession(at(1), { visibility: 'private' })
  await db.execute(sql`DROP TABLE session_sharing_choices`)
  await db.execute(sql`ALTER TABLE events DROP COLUMN moved_from_at`)

  await runStatements(STATEMENTS)
  const first = await choices()
  expect(first).toHaveLength(1)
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

  await runStatements(STATEMENTS)
  expect(await choices()).toEqual(first)
})

it('writes only the parts a session shares less of than its series', async () => {
  await seedSeries()
  await link({ seriesId: SERIES })
  await seedSession(at(1))
  await seedSession(at(2), { visibility: 'busy' })
  await seedSession(at(3), { locationVisible: false })
  await seedSession(at(4), { descriptionVisible: false, seriesSlot: 1 })
  await seedSession(at(5), { details: [note(false)] })
  await seedSession(at(6), { visibility: 'public' })
  await seedSession(at(7), { visibility: 'private', status: 'completed' })
  await seedSession(at(-4), { visibility: 'private' })

  await runStatements(STATEMENTS)
  const none = {
    userId: OWNER,
    seriesId: SERIES,
    timeZone: 'America/New_York',
    seriesSlot: 0,
    onRule: true,
    visibility: null,
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    heldDates: [],
  }
  expect(await choices()).toMatchObject([
    { ...none, originalStartAt: at(2), visibility: 'busy' },
    { ...none, originalStartAt: at(3), locationHidden: true },
    { ...none, originalStartAt: at(4), seriesSlot: 1, descriptionHidden: true },
    { ...none, originalStartAt: at(5), hiddenBlockIds: ['n1'] },
  ])
})

it('keeps a changed date by its original start, unless it shares nothing at all', async () => {
  await seedSeries()
  await link({ seriesId: SERIES })
  const moved = await seedSession(at(1.5), { visibility: 'busy' })
  await link({
    kind: 'override',
    recurringEventId: 'master',
    eventId: moved,
    originalStartAt: at(1),
  })
  const extra = await seedSession(at(2.5), { visibility: 'private' })
  await link({
    kind: 'override',
    etag: RDATE_ETAG,
    recurringEventId: 'master',
    eventId: extra,
    originalStartAt: at(2.5),
  })
  const imported = await seedSession(at(3.5), SHARES_NOTHING)
  await link({
    kind: 'override',
    recurringEventId: 'master',
    eventId: imported,
    originalStartAt: at(3),
  })
  await seedSession(at(4), SHARES_NOTHING)

  await runStatements(STATEMENTS)
  expect(await choices()).toMatchObject([
    { originalStartAt: at(1), onRule: true, visibility: 'busy' },
    { originalStartAt: at(2.5), onRule: false, visibility: 'private' },
    {
      originalStartAt: at(4),
      onRule: true,
      visibility: 'private',
      locationHidden: true,
      descriptionHidden: true,
      hiddenBlockIds: ['n1'],
    },
  ])
})

it('reads a changed date from a calendar that was deselected as one the rule places', async () => {
  await seedSeries()
  await link({ seriesId: SERIES })
  const released = await seedSession(at(2.5), { visibility: 'private' })
  await link({
    kind: 'override',
    etag: DESELECTED_ETAG,
    state: 'detached',
    recurringEventId: 'master',
    eventId: released,
    originalStartAt: at(2.5),
  })

  await runStatements(STATEMENTS)
  expect(await choices()).toMatchObject([{ originalStartAt: at(2.5), onRule: true }])
})

it('reads a series with no zone as UTC and a details list that is no list as empty', async () => {
  await seedSeries({ timeZone: null })
  await link({ seriesId: SERIES, state: 'detached' })
  const session = await seedSession(at(1), { visibility: 'private' })
  await db.execute(sql`UPDATE events SET details = '{}'::jsonb WHERE id = ${session}`)

  await runStatements(STATEMENTS)
  expect(await choices()).toMatchObject([{ timeZone: 'UTC', hiddenBlockIds: [] }])
  await db.delete(sessionSharingChoices)
  await db.execute(sql`UPDATE event_series SET details = '"text"'::jsonb`)
  await runStatements(STATEMENTS)
  expect(await choices()).toMatchObject([{ timeZone: 'UTC', hiddenBlockIds: [] }])
})

it('writes nothing for a series no import made', async () => {
  await seedSeries()
  await seedSession(at(1), { visibility: 'private' })
  await runStatements(STATEMENTS)
  expect(await choices()).toEqual([])
})

it('holds one choice per session, with at least one part, and goes with its series', async () => {
  await seedSeries()
  const choice = {
    userId: OWNER,
    seriesId: SERIES,
    originalStartAt: at(1),
    timeZone: 'UTC',
    onRule: true,
  }
  await expect(db.insert(sessionSharingChoices).values(choice)).rejects.toThrow()
  await db.insert(sessionSharingChoices).values({ ...choice, locationHidden: true })
  await expect(
    db.insert(sessionSharingChoices).values({ ...choice, visibility: 'busy' }),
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
