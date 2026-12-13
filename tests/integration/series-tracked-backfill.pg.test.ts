import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0054's backfill (#798, data-only): series are tracked by default
// now, so every series the person made becomes tracked, and so do its pending
// occurrences. A series the Google import made stays untracked, with its rows.
// It is known by either marker: a google_event_links row targets it (any kind,
// any state), or one of its rows (any status) is a link's event (an override
// or an RDATE row), which outlives the master link after a disconnect with
// "remove" or a master that turned fallback or one-off. An ended series with
// neither marker, whose owner has an import calendar row, stays untracked too:
// that is what those paths leave of a series with no exceptions. Completed
// occurrences and one-off events keep what they had. Each rule has a fixture
// only it holds: the series link (IMPORTED), the row link (ROW_LINKED, open, so
// the ended rule cannot hold it) and the ended rule (TURNED_FALLBACK_BARE). The
// statements are read from the migration file and sent one by one, as the neon-http migrator sends them, on
// a schema the migrator has already taken past 0054, as a re-run would meet it.

vi.mock('server-only', () => ({}))

import { eq, inArray, or } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { disconnectImport } from '@/server/google-import/manage'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/gear-backfill'

const STATEMENTS = migrationStatements('0054_series_tracked_backfill')

const ROBIN = '0a000000-0000-4000-8000-0000000007a0'
const SAM = '0b000000-0000-4000-8000-0000000007b0'
const NOOR = '0c000000-0000-4000-8000-0000000007c0'
const OWNERS = [ROBIN, SAM, NOOR]
const ROBIN_CALENDAR = 'robin.quill@example.test'
const NOOR_CALENDAR = 'noor.vale@example.test'
const ETAG = '"1"'

// Series: the hex digits after the owner's letter keep the ids in seed order.
const PLAIN = '00000000-0000-4000-8000-00000000a701'
const PLAIN_TRACKED = '00000000-0000-4000-8000-00000000a702'
const IMPORTED = '00000000-0000-4000-8000-00000000a703'
const IMPORTED_DETACHED = '00000000-0000-4000-8000-00000000a704'
const CANCELLED_ONLY = '00000000-0000-4000-8000-00000000a705'
const TURNED_FALLBACK = '00000000-0000-4000-8000-00000000a706'
const TURNED_ONE_OFF = '00000000-0000-4000-8000-00000000a707'
const TURNED_FALLBACK_BARE = '00000000-0000-4000-8000-00000000a708'
const ENDS_LATER = '00000000-0000-4000-8000-00000000a709'
const ROW_LINKED = '00000000-0000-4000-8000-00000000a70a'
const SAM_PLAIN = '00000000-0000-4000-8000-00000000b701'
const SAM_ENDED = '00000000-0000-4000-8000-00000000b702'
const NOOR_REMOVED = '00000000-0000-4000-8000-00000000c701'
const NOOR_REMOVED_BARE = '00000000-0000-4000-8000-00000000c702'
/** A series' title ends with the last hex digits of its id. */
const TITLE_ID_DIGITS = 3

const START_MINUTES = 420
const DURATION_MIN = 30
const MINUTE_MS = 60_000
const SLOT_MS = DURATION_MIN * MINUTE_MS
const DAY_MS = 24 * 60 * MINUTE_MS
const HOUR_MS = 60 * MINUTE_MS
/** One millisecond: the least step SERIES_STAMP moves a stamp past the one the row held (#473). */
const STAMP_STEP_MS = 1
/** `Math.sign` of a stamp's move: kept, or moved later. */
const STAMP_KEPT = 0
const STAMP_MOVED = 1
/** Rows start two days either side of the real clock, each a slot after the last: never across now. */
const SIDE_DAYS = 2

const NOW = new Date()
const PAST = new Date(NOW.getTime() - SIDE_DAYS * DAY_MS)
const FUTURE = new Date(NOW.getTime() + SIDE_DAYS * DAY_MS)

type Status = 'pending' | 'completed'

interface SeriesSeed {
  readonly id: string
  readonly userId: string
  readonly trackedBefore: boolean
  readonly trackedAfter: boolean
  /** Set on a series that ended (`endSeries` in plan.ts), or will end. */
  readonly until?: Date
}

interface EventSeed {
  readonly title: string
  readonly userId: string
  /** Null: a one-off. */
  readonly seriesId: string | null
  readonly status: Status
  readonly startAt: Date
  readonly trackedBefore: boolean
  readonly trackedAfter: boolean
}

const SERIES: readonly SeriesSeed[] = [
  { id: PLAIN, userId: ROBIN, trackedBefore: false, trackedAfter: true },
  { id: PLAIN_TRACKED, userId: ROBIN, trackedBefore: true, trackedAfter: true },
  { id: IMPORTED, userId: ROBIN, trackedBefore: false, trackedAfter: false },
  { id: IMPORTED_DETACHED, userId: ROBIN, trackedBefore: false, trackedAfter: false },
  { id: CANCELLED_ONLY, userId: ROBIN, trackedBefore: false, trackedAfter: false },
  { id: TURNED_FALLBACK, userId: ROBIN, trackedBefore: false, trackedAfter: false, until: PAST },
  { id: TURNED_ONE_OFF, userId: ROBIN, trackedBefore: false, trackedAfter: false, until: PAST },
  // No exceptions: its master turned fallback and no link or row of it is left to name it.
  {
    id: TURNED_FALLBACK_BARE,
    userId: ROBIN,
    trackedBefore: false,
    trackedAfter: false,
    until: PAST,
  },
  // The person's, ending later: open still, so tracked though Robin imports.
  { id: ENDS_LATER, userId: ROBIN, trackedBefore: false, trackedAfter: true, until: FUTURE },
  // Open, no link names it: only its override row's link (by event) marks it, so rule 2 alone holds it.
  { id: ROW_LINKED, userId: ROBIN, trackedBefore: false, trackedAfter: false },
  { id: SAM_PLAIN, userId: SAM, trackedBefore: false, trackedAfter: true },
  // The person's, ended: tracked, as Sam has never had an import calendar.
  { id: SAM_ENDED, userId: SAM, trackedBefore: false, trackedAfter: true, until: PAST },
  { id: NOOR_REMOVED, userId: NOOR, trackedBefore: false, trackedAfter: false },
  // No exceptions: the "remove" disconnect ends it and deletes its only link.
  { id: NOOR_REMOVED_BARE, userId: NOOR, trackedBefore: false, trackedAfter: false },
]

const EVENTS: readonly EventSeed[] = [
  {
    title: 'Plain past pending',
    userId: ROBIN,
    seriesId: PLAIN,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Plain future pending',
    userId: ROBIN,
    seriesId: PLAIN,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Plain completed',
    userId: ROBIN,
    seriesId: PLAIN,
    status: 'completed',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Plain tracked series, untracked pending',
    userId: ROBIN,
    seriesId: PLAIN_TRACKED,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Imported pending',
    userId: ROBIN,
    seriesId: IMPORTED,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Imported detached pending',
    userId: ROBIN,
    seriesId: IMPORTED_DETACHED,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Cancelled-only pending',
    userId: ROBIN,
    seriesId: CANCELLED_ONLY,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned fallback override',
    userId: ROBIN,
    seriesId: TURNED_FALLBACK,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned fallback past pending',
    userId: ROBIN,
    seriesId: TURNED_FALLBACK,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned fallback bare past pending',
    userId: ROBIN,
    seriesId: TURNED_FALLBACK_BARE,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Ends later future pending',
    userId: ROBIN,
    seriesId: ENDS_LATER,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Row-linked override',
    userId: ROBIN,
    seriesId: ROW_LINKED,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Row-linked future pending',
    userId: ROBIN,
    seriesId: ROW_LINKED,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned one-off completed override',
    userId: ROBIN,
    seriesId: TURNED_ONE_OFF,
    status: 'completed',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned one-off past pending',
    userId: ROBIN,
    seriesId: TURNED_ONE_OFF,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Turned one-off, the one-off',
    userId: ROBIN,
    seriesId: null,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'One-off pending',
    userId: ROBIN,
    seriesId: null,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'One-off tracked',
    userId: ROBIN,
    seriesId: null,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: true,
    trackedAfter: true,
  },
  {
    title: 'One-off completed',
    userId: ROBIN,
    seriesId: null,
    status: 'completed',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Sam plain pending',
    userId: SAM,
    seriesId: SAM_PLAIN,
    status: 'pending',
    startAt: FUTURE,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Sam ended past pending',
    userId: SAM,
    seriesId: SAM_ENDED,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Removed past override',
    userId: NOOR,
    seriesId: NOOR_REMOVED,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Removed past pending',
    userId: NOOR,
    seriesId: NOOR_REMOVED,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
  // Its upcoming rows are generated, so the "remove" disconnect deletes them; this one stays.
  {
    title: 'Removed bare past pending',
    userId: NOOR,
    seriesId: NOOR_REMOVED_BARE,
    status: 'pending',
    startAt: PAST,
    trackedBefore: false,
    trackedAfter: false,
  },
]

type NewLink = typeof googleEventLinks.$inferInsert

/** Robin's link in Robin's calendar. */
function robinLink(fields: Omit<NewLink, 'userId' | 'calendarId' | 'etag'>): NewLink {
  return { userId: ROBIN, calendarId: ROBIN_CALENDAR, etag: ETAG, ...fields }
}

/** The links each import path leaves, by event title for the ones that target a row. */
function links(eventIds: ReadonlyMap<string, string>): NewLink[] {
  const eventId = (title: string): string => eventIds.get(title)!
  return [
    robinLink({ googleEventId: 'g-imported', kind: 'series', seriesId: IMPORTED }),
    robinLink({
      googleEventId: 'g-imported-detached',
      kind: 'series',
      seriesId: IMPORTED_DETACHED,
      state: 'detached',
    }),
    // A skipped slot, and the series' only link: its master's link (`g-cancelled`) is not seeded.
    robinLink({
      googleEventId: 'g-cancelled_1',
      kind: 'cancelled',
      seriesId: CANCELLED_ONLY,
      recurringEventId: 'g-cancelled',
      originalStartAt: FUTURE,
    }),
    // A series that turned fallback: `retire` ends it, the master's link is
    // rewritten with no target (`fresh`), and its override link stays active.
    robinLink({ googleEventId: 'g-fallback', kind: 'fallback' }),
    // Another that turned fallback, with no override: the target-less link is all it leaves.
    robinLink({ googleEventId: 'g-fallback-bare', kind: 'fallback' }),
    robinLink({
      googleEventId: 'g-fallback_1',
      kind: 'override',
      eventId: eventId('Turned fallback override'),
      recurringEventId: 'g-fallback',
      originalStartAt: PAST,
    }),
    // A series that turned one-off: `retire` ends it, the master's link now
    // targets the new one-off, and its kept override's link is detached.
    robinLink({
      googleEventId: 'g-one-off',
      kind: 'event',
      eventId: eventId('Turned one-off, the one-off'),
    }),
    robinLink({
      googleEventId: 'g-one-off_1',
      kind: 'override',
      eventId: eventId('Turned one-off completed override'),
      recurringEventId: 'g-one-off',
      originalStartAt: PAST,
      state: 'detached',
    }),
    // An open series with no series link: its override's link (by event) is its only marker.
    robinLink({
      googleEventId: 'g-row-linked_1',
      kind: 'override',
      eventId: eventId('Row-linked override'),
      recurringEventId: 'g-row-linked',
      originalStartAt: FUTURE,
    }),
    // Noor's import, before the disconnect.
    {
      userId: NOOR,
      calendarId: NOOR_CALENDAR,
      etag: ETAG,
      googleEventId: 'g-removed',
      kind: 'series',
      seriesId: NOOR_REMOVED,
    },
    {
      userId: NOOR,
      calendarId: NOOR_CALENDAR,
      etag: ETAG,
      googleEventId: 'g-removed_1',
      kind: 'override',
      eventId: eventId('Removed past override'),
      recurringEventId: 'g-removed',
      originalStartAt: PAST,
    },
    {
      userId: NOOR,
      calendarId: NOOR_CALENDAR,
      etag: ETAG,
      googleEventId: 'g-removed-bare',
      kind: 'series',
      seriesId: NOOR_REMOVED_BARE,
    },
  ]
}

/** Every seeded row, then Noor's disconnect with "remove", as the app runs it. */
async function seed(): Promise<void> {
  await db.delete(users).where(inArray(users.id, OWNERS))
  await db.insert(users).values([
    { id: ROBIN, email: 'robin.quill@example.test', name: 'Robin Quill' },
    { id: SAM, email: 'sam.reed@example.test', name: 'Sam Reed' },
    { id: NOOR, email: 'noor.vale@example.test', name: 'Noor Vale' },
  ])
  await db.insert(googleImportCalendars).values(
    [
      [ROBIN, ROBIN_CALENDAR, 'Robin Quill'],
      [NOOR, NOOR_CALENDAR, 'Noor Vale'],
    ].map(([userId, calendarId, summary]) => ({
      userId: userId!,
      calendarId: calendarId!,
      summary: summary!,
      accessRole: 'owner' as const,
      selected: true,
    })),
  )
  await db.insert(eventSeries).values(
    SERIES.map(({ id, userId, trackedBefore, until }) => ({
      id,
      userId,
      title: `Series ${id.slice(-TITLE_ID_DIGITS)}`,
      tracked: trackedBefore,
      freq: 'daily' as const,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      until: until ?? null,
    })),
  )
  const inserted = await db
    .insert(events)
    .values(
      EVENTS.map(({ title, userId, seriesId, status, startAt, trackedBefore }, index) => ({
        userId,
        seriesId,
        title,
        status,
        tracked: trackedBefore,
        startAt: new Date(startAt.getTime() + index * SLOT_MS),
        endAt: new Date(startAt.getTime() + (index + 1) * SLOT_MS),
      })),
    )
    .returning({ id: events.id, title: events.title })
  await db
    .insert(googleEventLinks)
    .values(links(new Map(inserted.map(({ id, title }) => [title, id]))))
  // Ends Noor's series and deletes their master links; the past override's link stays, detached.
  await disconnectImport(NOOR, 'remove', NOW)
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

const SERIES_AFTER = Object.fromEntries(SERIES.map(({ id, trackedAfter }) => [id, trackedAfter]))
const EVENTS_AFTER = Object.fromEntries(
  EVENTS.map(({ title, trackedAfter }) => [title, trackedAfter]),
)

async function trackedSeries(): Promise<Record<string, boolean>> {
  return Object.fromEntries((await allSeries()).map((row) => [row.id, row.tracked]))
}

async function trackedEvents(): Promise<Record<string, boolean>> {
  return Object.fromEntries((await allEvents()).map((row) => [row.title, row.tracked]))
}

/** Each row without the named columns. */
function without<T extends object>(rows: readonly T[], names: readonly string[]) {
  return rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name))),
  )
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

it('meets an orphan after the "remove" disconnect: no link names the series, one names its row', async () => {
  const named = await db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.seriesId, NOOR_REMOVED))
  expect(named).toEqual([])
  const [override] = await db
    .select({ state: googleEventLinks.state, eventId: googleEventLinks.eventId })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.googleEventId, 'g-removed_1'))
  expect(override).toMatchObject({ state: 'detached', eventId: expect.any(String) })
  const [series] = await db
    .select({ until: eventSeries.until })
    .from(eventSeries)
    .where(eq(eventSeries.id, NOOR_REMOVED))
  expect(series!.until).toEqual(NOW)
})

it('meets a bare orphan after the "remove" disconnect: ended, and no link names it or its rows', async () => {
  const [series] = await db
    .select({ until: eventSeries.until })
    .from(eventSeries)
    .where(eq(eventSeries.id, NOOR_REMOVED_BARE))
  expect(series!.until).toEqual(NOW)
  const rows = await db
    .select({ id: events.id, title: events.title })
    .from(events)
    .where(eq(events.seriesId, NOOR_REMOVED_BARE))
  expect(rows.map(({ title }) => title)).toEqual(['Removed bare past pending'])
  const named = await db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(
      or(
        eq(googleEventLinks.seriesId, NOOR_REMOVED_BARE),
        inArray(
          googleEventLinks.eventId,
          rows.map(({ id }) => id),
        ),
      ),
    )
  expect(named).toEqual([])
})

it('tracks every series the person made, and leaves every imported series untracked', async () => {
  await runStatements(STATEMENTS)

  expect(await trackedSeries()).toEqual(SERIES_AFTER)
})

it("tracks those series' pending rows, and leaves completed, imported and one-off rows alone", async () => {
  await runStatements(STATEMENTS)

  expect(await trackedEvents()).toEqual(EVENTS_AFTER)
})

it('writes only tracked and updated_at on series, only tracked on events, and keeps every row', async () => {
  const seriesBefore = await allSeries()
  const eventsBefore = await allEvents()

  await runStatements(STATEMENTS)

  const seriesAfter = await allSeries()
  expect(without(seriesAfter, ['tracked', 'updatedAt'])).toEqual(
    without(seriesBefore, ['tracked', 'updatedAt']),
  )
  expect(without(await allEvents(), ['tracked'])).toEqual(without(eventsBefore, ['tracked']))
  // A series the backfill tracks gets a later stamp; any other keeps its own.
  const stamps = seriesAfter.map((after, index) => {
    const before = seriesBefore[index]!.updatedAt.getTime()
    return [after.id, Math.sign(after.updatedAt.getTime() - before)]
  })
  expect(Object.fromEntries(stamps)).toEqual(
    Object.fromEntries(
      SERIES.map(({ id, trackedBefore, trackedAfter }) => [
        id,
        trackedBefore === trackedAfter ? STAMP_KEPT : STAMP_MOVED,
      ]),
    ),
  )
})

it('stamps a series it tracks a step past a stamp ahead of the clock, as SERIES_STAMP does', async () => {
  const ahead = new Date(Date.now() + HOUR_MS)
  await db.update(eventSeries).set({ updatedAt: ahead }).where(eq(eventSeries.id, SAM_PLAIN))

  await runStatements(STATEMENTS)

  const [row] = await db
    .select({ updatedAt: eventSeries.updatedAt })
    .from(eventSeries)
    .where(eq(eventSeries.id, SAM_PLAIN))
  expect(row!.updatedAt).toEqual(new Date(ahead.getTime() + STAMP_STEP_MS))
})

it('changes nothing, not even a stamp, when run again, in either order', async () => {
  await runStatements(STATEMENTS)
  const seriesOnce = await allSeries()
  const eventsOnce = await allEvents()

  await runStatements(STATEMENTS)
  await runStatements([...STATEMENTS].reverse())

  expect(await allSeries()).toEqual(seriesOnce)
  expect(await allEvents()).toEqual(eventsOnce)
})

// Only on a still database: with the old code live, only the series update first is safe (the doc).
it('gives the same result on a still database when the event update runs first', async () => {
  await runStatements([...STATEMENTS].reverse())

  expect(await trackedSeries()).toEqual(SERIES_AFTER)
  expect(await trackedEvents()).toEqual(EVENTS_AFTER)
})
