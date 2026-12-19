import { beforeAll, beforeEach, expect, it, vi } from 'vitest'

// Migration 0054's backfill (#798, data-only): series are tracked by default
// now, so every series the person made becomes tracked, and so do its pending
// occurrences. A series the Google import made stays untracked, with its rows.
// It is known by either marker: a google_event_links row targets it (any kind,
// any state), or one of its rows (any status) is a link's event (an override
// or an RDATE row), which outlives the master link after a disconnect with
// "remove" or a master that turned fallback or one-off. An ended series with
// neither marker, whose owner has an import calendar row, stays untracked too:
// that is what those paths leave of a series with no exceptions. Each rule has
// a fixture only it holds: the series link (IMPORTED), the row link
// (ROW_LINKED, open, so the ended rule cannot hold it) and the ended rule
// (TURNED_FALLBACK_BARE). First, though, the completed rows of a series already
// tracked (imported ones included) become tracked: #798's streak counts only
// tracked rows, and those rows counted before it. Completed rows of a series
// 0054 tracks, and one-off events, keep what they had. The migration is one
// statement, read from its file and sent as the neon-http migrator sends it, on
// a schema the migrator has already taken past 0054, as a re-run would meet it.

vi.mock('server-only', () => ({}))

import { eq, inArray, or } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import {
  weeklyStreakFromCounts,
  zonedWeekBounds,
  zonedWeekKey,
  type WeeklyFitEvent,
} from '@/lib/weekly-fit'
import { disconnectImport } from '@/server/google-import/manage'
import { resetDatabase } from '../e2e/support/database'
import { doBlock } from './support/gear-backfill'
import { migrationStatements, runStatements } from './support/migrations'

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
const HABIT = '00000000-0000-4000-8000-00000000a70b'
const HAND_MADE = '00000000-0000-4000-8000-00000000a70c'
const IMPORTED_TRACKED = '00000000-0000-4000-8000-00000000a70d'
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

/** The suite runs in UTC (vitest.integration.config.ts), and so do its weeks. */
const ZONE = 'UTC'
const DAYS_PER_WEEK = 7
/** Wednesday 00:00: a week's rows start here, a day's slots at most from it, so never across a week. */
const MIDWEEK_DAYS = 3
const THIS_WEEK_START = zonedWeekBounds(NOW, ZONE).start

/** Midweek of the week `weeks` before the one holding now. */
function weeksAgo(weeks: number): Date {
  return new Date(THIS_WEEK_START.getTime() + (MIDWEEK_DAYS - weeks * DAYS_PER_WEEK) * DAY_MS)
}

/** HABIT's sessions, one in each of the last three weeks: its streak before #798. */
const HABIT_WEEKS = 3
/** IMPORTED_TRACKED's one session, last week. */
const IMPORTED_TRACKED_WEEKS = 1
/** HAND_MADE's sessions, one in each of the last two weeks, done while it was untracked. */
const HAND_MADE_WEEKS = 2
const NO_STREAK = 0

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
  // A habit before #798: tracking switched on after some sessions were done.
  { id: HABIT, userId: ROBIN, trackedBefore: true, trackedAfter: true },
  // The person's, untracked until 0054: its past sessions were not done as a habit.
  { id: HAND_MADE, userId: ROBIN, trackedBefore: false, trackedAfter: true },
  // The import's, tracked by its owner: rule 1 names it, and it stays tracked.
  { id: IMPORTED_TRACKED, userId: ROBIN, trackedBefore: true, trackedAfter: true },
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
  // Done before tracking was switched on, so generated untracked: they counted, and still must.
  {
    title: 'Habit legacy session, 1 week ago',
    userId: ROBIN,
    seriesId: HABIT,
    status: 'completed',
    startAt: weeksAgo(1),
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Habit tracked session, 2 weeks ago',
    userId: ROBIN,
    seriesId: HABIT,
    status: 'completed',
    startAt: weeksAgo(2),
    trackedBefore: true,
    trackedAfter: true,
  },
  {
    title: 'Habit legacy session, 3 weeks ago',
    userId: ROBIN,
    seriesId: HABIT,
    status: 'completed',
    startAt: weeksAgo(3),
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Imported tracked legacy session, 1 week ago',
    userId: ROBIN,
    seriesId: IMPORTED_TRACKED,
    status: 'completed',
    startAt: weeksAgo(1),
    trackedBefore: false,
    trackedAfter: true,
  },
  {
    title: 'Hand-made session, 1 week ago',
    userId: ROBIN,
    seriesId: HAND_MADE,
    status: 'completed',
    startAt: weeksAgo(1),
    trackedBefore: false,
    trackedAfter: false,
  },
  {
    title: 'Hand-made session, 2 weeks ago',
    userId: ROBIN,
    seriesId: HAND_MADE,
    status: 'completed',
    startAt: weeksAgo(2),
    trackedBefore: false,
    trackedAfter: false,
  },
]

/** Completed rows of the series 0054 itself tracks: left untracked, so a re-run would track them. */
const RERUN_TRACKS = [
  'Plain completed',
  'Hand-made session, 1 week ago',
  'Hand-made session, 2 weeks ago',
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
    robinLink({ googleEventId: 'g-imported-tracked', kind: 'series', seriesId: IMPORTED_TRACKED }),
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

/** A habit with no weekly target: one completed session meets a week. */
const NO_WEEKLY_TARGET = null

/**
 * The streak of series `id` over `rows`: completed sessions with a start,
 * counted per week as the Events query keys them (`zonedWeekKey`), then read
 * by the app's `weeklyStreakFromCounts`.
 */
function streakOf(id: string, rows: readonly WeeklyFitEvent[]): number {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (row.seriesId !== id || row.status !== 'completed' || row.startAt === null) continue
    const week = zonedWeekKey(row.startAt, ZONE)
    counts.set(week, (counts.get(week) ?? 0) + 1)
  }
  return weeklyStreakFromCounts(counts, NO_WEEKLY_TARGET, NOW, ZONE)
}

/** The streak before #798: every completed occurrence counted. */
function streakBefore798(id: string, rows: readonly WeeklyFitEvent[]): number {
  return streakOf(id, rows)
}

/**
 * The streak #798 shows: only tracked completed occurrences count, as the
 * Events query's `trackedCount` counts them (src/server/queries/event-table.ts).
 */
function streakAfter798(
  id: string,
  rows: readonly (WeeklyFitEvent & { readonly tracked: boolean })[],
): number {
  return streakOf(
    id,
    rows.filter(({ tracked }) => tracked),
  )
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await seed()
})

it('is one DO block, so it commits all or nothing: completed rows first, then series, then pending rows', () => {
  expect(STATEMENTS).toHaveLength(1)
  const [statement] = STATEMENTS
  expect(statement).toMatch(/^(--[^\n]*\n)*DO \$\$/)
  expect(doBlock(statement!)).toBe(statement!.slice(statement!.indexOf('DO $$')))
  expect(statement).not.toMatch(/\bCOMMIT\b|\bROLLBACK\b/i)
  // Each update by its table, and by the status it picks when it picks one.
  const updates = statement!
    .split(/^\s*UPDATE /m)
    .slice(1)
    .map((update) => [/^"(\w+)"/.exec(update)?.[1], /"status" = '(\w+)'/.exec(update)?.[1]])
  expect(updates).toEqual([
    ['events', 'completed'],
    ['event_series', undefined],
    ['events', 'pending'],
  ])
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

it("tracks those series' pending rows and every tracked series' completed rows, imported ones too; leaves the rest alone", async () => {
  await runStatements(STATEMENTS)

  expect(await trackedEvents()).toEqual(EVENTS_AFTER)
})

it("keeps an existing habit's streak: #798's tracked-only count after 0054 equals the old count before", async () => {
  const before = await allEvents()
  // Without the completed-row step, #798 would cut these streaks short.
  expect(streakAfter798(HABIT, before)).toBe(NO_STREAK)

  await runStatements(STATEMENTS)

  const after = await allEvents()
  for (const [id, weeks] of [
    [HABIT, HABIT_WEEKS],
    [IMPORTED_TRACKED, IMPORTED_TRACKED_WEEKS],
  ] as const) {
    expect(streakBefore798(id, before)).toBe(weeks)
    expect(streakAfter798(id, after)).toBe(weeks)
  }
})

it('gives a series 0054 newly tracks no streak from the weeks before it was tracked', async () => {
  // The sessions are there; they were done while it was untracked.
  expect(streakBefore798(HAND_MADE, await allEvents())).toBe(HAND_MADE_WEEKS)

  await runStatements(STATEMENTS)

  expect(streakAfter798(HAND_MADE, await allEvents())).toBe(NO_STREAK)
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

// Why the header forbids a re-run: the series 0054 tracked now pass the
// completed-row step, so their past sessions would join the streak.
it('must never run twice: a re-run tracks the past sessions of the series the first run tracked, and nothing else', async () => {
  await runStatements(STATEMENTS)
  const seriesOnce = await allSeries()
  const eventsOnce = await allEvents()

  await runStatements(STATEMENTS)

  expect(await allSeries()).toEqual(seriesOnce)
  const eventsTwice = await allEvents()
  expect(without(eventsTwice, ['tracked'])).toEqual(without(eventsOnce, ['tracked']))
  const changed = eventsTwice
    .filter((row, index) => row.tracked !== eventsOnce[index]!.tracked)
    .map(({ title, tracked }) => [title, tracked])
  expect(Object.fromEntries(changed)).toEqual(
    Object.fromEntries(RERUN_TRACKS.map((title) => [title, true])),
  )
  expect(streakAfter798(HAND_MADE, eventsTwice)).toBe(HAND_MADE_WEEKS)
})
