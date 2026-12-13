import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0054's backfill (#798, data-only): series are tracked by default
// now, so every series the person made (not one the Google import made, which
// a google_event_links row targets) becomes tracked, and so do its pending
// occurrences. Completed occurrences, imported series and their rows, and
// one-off events keep what they had. The statements are read from the
// migration file and sent one by one, as the neon-http migrator sends them, on
// a schema the migrator has already taken past 0054, as a re-run would meet it.

vi.mock('server-only', () => ({}))

import { inArray } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/gear-backfill'

const STATEMENTS = migrationStatements('0054_series_tracked_backfill')

const ROBIN = '0a000000-0000-4000-8000-0000000007a0'
const SAM = '0b000000-0000-4000-8000-0000000007b0'
const OWNERS = [ROBIN, SAM]
const CALENDAR = 'robin.quill@example.test'

// Series: the hex digits after the owner's letter keep the ids in seed order.
const PLAIN = '00000000-0000-4000-8000-00000000a701'
const PLAIN_TRACKED = '00000000-0000-4000-8000-00000000a702'
const IMPORTED = '00000000-0000-4000-8000-00000000a703'
const IMPORTED_DETACHED = '00000000-0000-4000-8000-00000000a704'
const SAM_PLAIN = '00000000-0000-4000-8000-00000000b701'

const SERIES_IDS = [PLAIN, PLAIN_TRACKED, IMPORTED, IMPORTED_DETACHED, SAM_PLAIN]

const START_MINUTES = 420
const DURATION_MIN = 30
const SLOT_MS = 30 * 60 * 1000

type Status = 'pending' | 'completed'

/** Each event: title, owner, series (null = one-off), status, tracked before, tracked after. */
const EVENTS: readonly (readonly [string, string, string | null, Status, boolean, boolean])[] = [
  ['Plain past pending', ROBIN, PLAIN, 'pending', false, true],
  ['Plain future pending', ROBIN, PLAIN, 'pending', false, true],
  ['Plain completed', ROBIN, PLAIN, 'completed', false, false],
  ['Plain tracked pending', ROBIN, PLAIN_TRACKED, 'pending', true, true],
  ['Imported pending', ROBIN, IMPORTED, 'pending', false, false],
  ['Imported detached pending', ROBIN, IMPORTED_DETACHED, 'pending', false, false],
  ['One-off pending', ROBIN, null, 'pending', false, false],
  ['One-off tracked', ROBIN, null, 'pending', true, true],
  ['One-off completed', ROBIN, null, 'completed', false, false],
  ['Sam plain pending', SAM, SAM_PLAIN, 'pending', false, true],
]

/** Each series and whether it is tracked after the backfill. */
const SERIES_AFTER: Readonly<Record<string, boolean>> = {
  [PLAIN]: true,
  [PLAIN_TRACKED]: true,
  [IMPORTED]: false,
  [IMPORTED_DETACHED]: false,
  [SAM_PLAIN]: true,
}

async function seed(): Promise<void> {
  await db.delete(users).where(inArray(users.id, OWNERS))
  await db.insert(users).values([
    { id: ROBIN, email: 'robin.quill@example.test', name: 'Robin Quill' },
    { id: SAM, email: 'sam.reed@example.test', name: 'Sam Reed' },
  ])
  await db.insert(googleImportCalendars).values({
    userId: ROBIN,
    calendarId: CALENDAR,
    summary: 'Robin Quill',
    accessRole: 'owner',
    selected: true,
  })
  await db.insert(eventSeries).values(
    SERIES_IDS.map((id) => ({
      id,
      userId: id === SAM_PLAIN ? SAM : ROBIN,
      title: `Series ${id.slice(-3)}`,
      tracked: id === PLAIN_TRACKED,
      freq: 'daily' as const,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
    })),
  )
  await db.insert(googleEventLinks).values([
    {
      userId: ROBIN,
      calendarId: CALENDAR,
      googleEventId: 'g-imported',
      kind: 'series',
      seriesId: IMPORTED,
      etag: '"1"',
    },
    {
      userId: ROBIN,
      calendarId: CALENDAR,
      googleEventId: 'g-imported-detached',
      kind: 'series',
      seriesId: IMPORTED_DETACHED,
      etag: '"1"',
      state: 'detached',
    },
  ])
  const base = Date.parse('2026-12-01T07:00:00Z')
  await db.insert(events).values(
    EVENTS.map(([title, userId, seriesId, status, tracked], index) => ({
      userId,
      seriesId,
      title,
      status,
      tracked,
      startAt: new Date(base + index * SLOT_MS * 2),
      endAt: new Date(base + index * SLOT_MS * 2 + SLOT_MS),
    })),
  )
}

/** Every column of every seeded series, by id. */
function allSeries() {
  return db
    .select()
    .from(eventSeries)
    .where(inArray(eventSeries.userId, OWNERS))
    .orderBy(eventSeries.id)
}

/** Every column of every seeded event, by title. */
function allEvents() {
  return db.select().from(events).where(inArray(events.userId, OWNERS)).orderBy(events.title)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await seed()
})

it('holds plain statements only: no DO block, no transaction, nothing but two updates', () => {
  expect(STATEMENTS).toHaveLength(2)
  for (const statement of STATEMENTS) {
    expect(statement).not.toMatch(/\bDO \$\$|\bBEGIN\b|\bCOMMIT\b/i)
    expect(statement).toMatch(/^(--[^\n]*\n)*UPDATE "(event_series|events)"/)
  }
})

it('tracks every series the person made, and leaves imported series untracked', async () => {
  await runStatements(STATEMENTS)

  const tracked = Object.fromEntries(
    (await allSeries()).map((series) => [series.id, series.tracked]),
  )
  expect(tracked).toEqual(SERIES_AFTER)
})

it("tracks those series' pending rows, and leaves completed, imported and one-off rows alone", async () => {
  await runStatements(STATEMENTS)

  const tracked = Object.fromEntries((await allEvents()).map((row) => [row.title, row.tracked]))
  expect(tracked).toEqual(
    Object.fromEntries(EVENTS.map(([title, , , , , after]) => [title, after])),
  )
})

it('writes no column but tracked, and keeps every row', async () => {
  const without = <T extends object>(rows: readonly T[]) =>
    rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'tracked')),
    )
  const seriesBefore = await allSeries()
  const eventsBefore = await allEvents()

  await runStatements(STATEMENTS)

  expect(without(await allSeries())).toEqual(without(seriesBefore))
  expect(without(await allEvents())).toEqual(without(eventsBefore))
})

it('changes nothing when run again, in either order', async () => {
  await runStatements(STATEMENTS)
  const seriesOnce = await allSeries()
  const eventsOnce = await allEvents()

  await runStatements(STATEMENTS)
  await runStatements([...STATEMENTS].reverse())

  expect(await allSeries()).toEqual(seriesOnce)
  expect(await allEvents()).toEqual(eventsOnce)
})

it('gives the same result when the event update runs before the series update', async () => {
  await runStatements([...STATEMENTS].reverse())

  const series = Object.fromEntries((await allSeries()).map((row) => [row.id, row.tracked]))
  expect(series).toEqual(SERIES_AFTER)
  const tracked = Object.fromEntries((await allEvents()).map((row) => [row.title, row.tracked]))
  expect(tracked).toEqual(
    Object.fromEntries(EVENTS.map(([title, , , , , after]) => [title, after])),
  )
})
