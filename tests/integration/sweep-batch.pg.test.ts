import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The read-path sweep (`generateEvents`) batched (cybond-specs#53), against a
// real Postgres. It used to read and write each series on its own, two
// statements per series; now it reads every series' window rows at once and
// writes every claim in one statement of each kind, so its statement count no
// longer grows with the series. Held here: the rows it inserts and the marks it
// leaves are exactly the ones the per-series sweep left (that sweep is kept
// below, as the test's oracle only), the count stays put for 1, 5 and 20
// series, a second sweep inserts nothing, and the guard still turns away each
// series that changed while the rest are written. A series whose own write
// fails (a stored row a CHECK now refuses) costs only itself, in the inserting
// claim and the mark-only one alike: the rest still generate, and it is
// reported. Only `next/cache` and `server-only` are
// mocked; the app's clock is frozen so both sweeps share it.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  eventSeries,
  events,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { serializeLoggedError } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { resolveGenerationWindow, skippedDays } from '@/lib/series-generation'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents, planSeriesGeneration } from '@/server/generation'
import {
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  keptInstanceStarts,
} from '@/server/google-import/skip-slots'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'
import { justBefore, recordSql, restoreFetch } from './support/race'

/** The per-series sweep's user and the batched sweep's: seeded alike. */
const ORACLE = '53000000-0000-4000-8000-000000000001'
const BATCHED = '53000000-0000-4000-8000-000000000002'
/** The users of the statement-count and race cases. */
const COUNTED = '53000000-0000-4000-8000-000000000003'
const RACED = '53000000-0000-4000-8000-000000000004'
const REPEATED = '53000000-0000-4000-8000-000000000005'
const BROKEN = '53000000-0000-4000-8000-000000000006'
const CAL = 'person@example.com'
const MASTER = 'imported0053'

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const MS_PER_WEEK = 7 * MS_PER_DAY
const MINUTES_PER_HOUR = 60
/** A Monday, noon UTC: the sweep's window runs eight weeks from here. */
const NOW = new Date('2027-01-04T12:00:00.000Z')
/** A later sweep: three days on, with new days due and marks to move. */
const LATER_DAYS = 3
/** The statement-count case's later sweep: one day on, no Monday slot enters the window. */
const NEXT_DAY = 1
const SERIES_COUNTS = [1, 5, 20] as const
/**
 * Series read, window rows, imported skip slots, kept instance starts, sharing choices, one write,
 * and what an ended copy of a meeting still fills: fixed rows (their starts and
 * all-day spans, one read), all rows, override slots.
 */
const SWEEP_STATEMENTS = 9
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const THURSDAY = 4
const FRIDAY = 5
const SATURDAY = 6
const LAST = -1
const RACE_START_HOUR = 6
const RACE_EDITED_HOUR = 7
const RACE_OTHER_HOUR = 8
const DURATION_MIN = 30

/** The sweep's write with occurrences to insert, and its mark-only claim. */
const GUARDED_INSERT = 'with claimed as'
const CLAIM_ONLY = 'update "event_series"'

type SeriesInsert = typeof eventSeries.$inferInsert
type SeriesRow = typeof eventSeries.$inferSelect

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [ORACLE, BATCHED, COUNTED, RACED, REPEATED, BROKEN].map((id, index) => ({
      id,
      email: `pg-sweep-batch-${index}@example.test`,
      name: 'Owner',
      username: `pg_sweep_batch_${index}`,
    })),
  )
})

afterEach(async () => {
  restoreFetch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const userId of [COUNTED, RACED, BROKEN]) {
    await db.delete(events).where(eq(events.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

function hoursAfterNow(days: number, hour: number): Date {
  const day = new Date(NOW.getTime() + days * MS_PER_DAY)
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour))
}

/** Every kind of series the sweep meets, by its title (unique per user). */
function variedSeries(): Omit<SeriesInsert, 'userId'>[] {
  return [
    {
      title: 'Weekly MWF',
      freq: 'weekly',
      weekdays: [MONDAY, WEDNESDAY, FRIDAY],
      startMinutes: 7 * MINUTES_PER_HOUR,
      durationMin: 45,
      timeZone: 'UTC',
    },
    {
      title: 'Daily fixed, New York',
      freq: 'daily',
      startMinutes: 18 * MINUTES_PER_HOUR + 30,
      durationMin: 60,
      timeZone: 'America/New_York',
      fixed: true,
      remindMinutesBefore: 10,
      tracked: true,
      weeklyTarget: 5,
      visibility: 'friends',
      location: 'Park',
      locationVisible: true,
      description: 'Easy pace',
      descriptionVisible: true,
      color: '#22c55e',
      details: [{ id: 'n1', kind: 'note', text: 'Warm up first', shared: false }],
    },
    {
      title: 'Overnight, Berlin',
      freq: 'weekly',
      weekdays: [SATURDAY],
      startMinutes: 22 * MINUTES_PER_HOUR,
      durationMin: 600,
      timeZone: 'Europe/Berlin',
    },
    {
      title: 'Monthly 15th, Tokyo',
      freq: 'monthly',
      dayOfMonth: 15,
      startMinutes: 8 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'Asia/Tokyo',
    },
    {
      title: 'Last Friday',
      freq: 'monthly',
      nthOrdinal: LAST,
      nthWeekday: FRIDAY,
      startMinutes: 17 * MINUTES_PER_HOUR,
      durationMin: 90,
      timeZone: null,
    },
    {
      title: 'Imported daily',
      freq: 'daily',
      startMinutes: 9 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
    },
    {
      title: 'Kept Tue Thu',
      freq: 'weekly',
      weekdays: [TUESDAY, THURSDAY],
      startMinutes: 12 * MINUTES_PER_HOUR,
      durationMin: 60,
      timeZone: 'UTC',
    },
    {
      title: 'Day variants',
      freq: 'weekly',
      weekdays: [MONDAY, TUESDAY],
      startMinutes: 6 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
      dayVariants: [
        {
          weekday: TUESDAY,
          title: 'Variant Tuesday',
          startMinutes: 17 * MINUTES_PER_HOUR,
          durationMin: 50,
        },
      ],
    },
    {
      title: 'Ended',
      freq: 'daily',
      startMinutes: 10 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
      until: new Date(NOW.getTime() - 3 * MS_PER_DAY),
    },
    {
      title: 'Bounded',
      freq: 'daily',
      startMinutes: 11 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
      until: new Date(NOW.getTime() + 2 * MS_PER_WEEK),
    },
    {
      title: 'Generated ahead',
      freq: 'daily',
      startMinutes: 13 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
      generatedThrough: new Date(NOW.getTime() + 12 * MS_PER_WEEK),
    },
    {
      title: 'Partly generated',
      freq: 'daily',
      startMinutes: 20 * MINUTES_PER_HOUR,
      durationMin: 30,
      timeZone: 'UTC',
      generatedThrough: new Date(NOW.getTime() + 6 * MS_PER_WEEK),
    },
  ]
}

/**
 * The varied series for `userId`, with their standing rows: the kept series'
 * pending, completed, checked-in, fixed and moved occurrences; the imported
 * series' EXDATE, cancelled instance, override and kept off-series instance;
 * and a one-off the sweep never reads.
 */
async function seedVaried(userId: string): Promise<void> {
  const inserted = await db
    .insert(eventSeries)
    .values(variedSeries().map((series) => ({ ...series, userId })))
    .returning({ id: eventSeries.id, title: eventSeries.title })
  const idOf = (title: string): string => inserted.find((row) => row.title === title)!.id
  const kept = idOf('Kept Tue Thu')
  const imported = idOf('Imported daily')
  const occurrence = (seriesId: string | null, title: string, startAt: Date) => ({
    userId,
    seriesId,
    title,
    startAt,
    endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
  })

  await db
    .insert(events)
    .values([
      occurrence(kept, 'Kept Tue Thu', hoursAfterNow(1, 12)),
      { ...occurrence(kept, 'Kept Tue Thu', hoursAfterNow(3, 12)), status: 'completed' as const },
      { ...occurrence(kept, 'Kept Tue Thu', hoursAfterNow(10, 12)), fixed: true },
      occurrence(kept, 'Kept Tue Thu, moved', hoursAfterNow(15, 15)),
      occurrence(null, 'One-off lunch', hoursAfterNow(2, 12)),
    ])
  const [checkedIn] = await db
    .insert(events)
    .values(occurrence(kept, 'Kept Tue Thu', hoursAfterNow(8, 12)))
    .returning({ id: events.id, startAt: events.startAt })
  await db.insert(checkIns).values({
    userId,
    eventId: checkedIn!.id,
    seriesId: kept,
    occurredAt: checkedIn!.startAt!,
    results: [] as never,
  })

  const [override] = await db
    .insert(events)
    .values(occurrence(imported, 'Imported daily', hoursAfterNow(10, 15)))
    .returning({ id: events.id })
  const [offRule] = await db
    .insert(events)
    .values(occurrence(null, 'Imported daily', hoursAfterNow(12, 9)))
    .returning({ id: events.id })
  await db.insert(googleImportCalendars).values({
    userId,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  const link = { userId, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: MASTER,
      kind: 'series',
      seriesId: imported,
      exdates: [hoursAfterNow(6, 9).toISOString()],
    },
    {
      ...link,
      googleEventId: `${MASTER}_cancelled`,
      kind: 'cancelled',
      seriesId: imported,
      recurringEventId: MASTER,
      originalStartAt: hoursAfterNow(8, 9),
    },
    {
      ...link,
      googleEventId: `${MASTER}_override`,
      kind: 'override',
      eventId: override!.id,
      recurringEventId: MASTER,
      originalStartAt: hoursAfterNow(10, 9),
    },
    {
      ...link,
      googleEventId: `${MASTER}_kept`,
      kind: 'instance',
      state: 'detached',
      eventId: offRule!.id,
      recurringEventId: MASTER,
      originalStartAt: hoursAfterNow(12, 9),
    },
  ])
}

/**
 * The sweep as it was before the batch, one series at a time: each series'
 * own window read (`planSeriesGeneration`), then its rows and its mark. Kept
 * here as the oracle only; nothing races it, so its plain writes are the ones
 * its guarded write made.
 */
async function sweepOneByOne(userId: string): Promise<number> {
  const now = new Date()
  const window = resolveGenerationWindow(now)
  const rows = await db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
  const fixedRows = importedFixedRows(userId)
  const [skipSlots, kept, spans] = await Promise.all([
    importedSkipSlots(userId, fixedRows),
    keptInstanceStarts(userId),
    importedAllDaySpans(fixedRows),
  ])
  let total = 0
  for (const series of rows) {
    const slots = skipSlots.get(series.id)
    const keptStarts = kept.get(series.id)
    const plan = await planSeriesGeneration(series, now, window, {
      sharingChoices: [],
      skipStartAtMs: keptStarts ? new Set([...(slots ?? []), ...keptStarts]) : slots,
      skipLocalDays: skippedDays(series.timeZone, slots),
      keptAllDaySpans: spans.get(series.id),
    })
    const markStays = plan.generatedThrough.getTime() === series.generatedThrough?.getTime()
    if (plan.rows.length === 0 && markStays) continue
    if (plan.rows.length > 0) await db.insert(events).values(plan.rows)
    await db
      .update(eventSeries)
      .set({ generatedThrough: plan.generatedThrough })
      .where(eq(eventSeries.id, series.id))
    total += plan.rows.length
  }
  return total
}

/** The columns two users seeded alike share: not the id, the owner or the stamps. */
const UNSHARED = ['id', 'userId', 'createdAt', 'updatedAt']

/** `row` without its unshared columns, nor `also`. */
function shared(row: object, ...also: string[]): Record<string, unknown> {
  const left = new Set([...UNSHARED, ...also])
  return Object.fromEntries(Object.entries(row).filter(([key]) => !left.has(key)))
}

/**
 * Every event and series row of `userId`, ids and stamps left out and each
 * series named by its title, sorted: two users seeded alike compare equal.
 */
async function snapshot(userId: string): Promise<{ events: string[]; series: string[] }> {
  const seriesRows = await db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
  const titleOf = new Map(seriesRows.map((row) => [row.id, row.title]))
  const eventRows = await db.select().from(events).where(eq(events.userId, userId))
  const eventsOut = eventRows.map((row) =>
    JSON.stringify({
      ...shared(row, 'seriesId'),
      series: row.seriesId === null ? null : titleOf.get(row.seriesId),
    }),
  )
  const seriesOut = seriesRows.map((row) => JSON.stringify(shared(row)))
  return { events: eventsOut.sort(), series: seriesOut.sort() }
}

/** The imported series' Google-held 09:00 slots: EXDATE, cancelled, override's original, kept. */
const SKIPPED_SLOT_DAYS = [6, 8, 10, 12]
/** An imported 09:00 slot Google holds nothing for. */
const OPEN_SLOT_DAY = 7
const IMPORTED_HOUR = 9

/** The start instants of `userId`'s imported series' occurrences. */
async function importedStarts(userId: string): Promise<Set<number>> {
  const [imported] = await db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), eq(eventSeries.title, 'Imported daily')))
  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(eq(events.seriesId, imported!.id))
  return new Set(rows.map((row) => row.startAt!.getTime()))
}

/** No occurrence of the imported series on a slot Google holds; one on an open slot. */
async function expectSkippedSlotsEmpty(userId: string): Promise<void> {
  const starts = await importedStarts(userId)
  for (const day of SKIPPED_SLOT_DAYS) {
    expect(starts.has(hoursAfterNow(day, IMPORTED_HOUR).getTime())).toBe(false)
  }
  expect(starts.has(hoursAfterNow(OPEN_SLOT_DAY, IMPORTED_HOUR).getTime())).toBe(true)
}

describe('the batched sweep against the per-series sweep', () => {
  it('inserts exactly the rows and leaves exactly the marks the per-series sweep did', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    await seedVaried(ORACLE)
    await seedVaried(BATCHED)
    expect(await snapshot(BATCHED)).toEqual(await snapshot(ORACLE))

    const oracleTotal = await sweepOneByOne(ORACLE)
    const batchedTotal = await generateEvents(BATCHED)

    expect(oracleTotal).toBeGreaterThan(0)
    expect(batchedTotal).toBe(oracleTotal)
    const after = await snapshot(BATCHED)
    expect(after).toEqual(await snapshot(ORACLE))
    // The skip slots, kept starts and standing rows held: fewer rows than every slot.
    expect(after.events.some((row) => row.includes('"Variant Tuesday"'))).toBe(true)
    await expectSkippedSlotsEmpty(BATCHED)

    // Three days on: new days are due, some marks only move.
    vi.setSystemTime(new Date(NOW.getTime() + LATER_DAYS * MS_PER_DAY))
    const oracleLater = await sweepOneByOne(ORACLE)
    const batchedLater = await generateEvents(BATCHED)

    expect(oracleLater).toBeGreaterThan(0)
    expect(batchedLater).toBe(oracleLater)
    expect(await snapshot(BATCHED)).toEqual(await snapshot(ORACLE))
    await expectSkippedSlotsEmpty(BATCHED)
  })

  it('inserts nothing and writes nothing on a second sweep at the same instant', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    await seedVaried(REPEATED)
    expect(await generateEvents(REPEATED)).toBeGreaterThan(0)
    const before = await snapshot(REPEATED)
    const sent = recordSql()

    const total = await generateEvents(REPEATED)

    expect(total).toBe(0)
    expect(await snapshot(REPEATED)).toEqual(before)
    expect(sent.some((sql) => sql.startsWith(GUARDED_INSERT))).toBe(false)
    expect(sent.some((sql) => sql.startsWith(CLAIM_ONLY))).toBe(false)
  })
})

async function seedWeekly(userId: string, count: number): Promise<void> {
  await db.insert(eventSeries).values(
    Array.from({ length: count }, (_, index) => ({
      userId,
      title: `Weekly ${index}`,
      freq: 'weekly' as const,
      weekdays: [MONDAY],
      startMinutes: 10 * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })),
  )
}

describe('the sweep’s statement count', () => {
  it('stays the same for 1, 5 and 20 series, inserting and claiming the mark alone', async () => {
    const fresh: number[] = []
    const later: number[] = []
    const laterClaims: number[] = []
    for (const count of SERIES_COUNTS) {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      await seedWeekly(COUNTED, count)
      const sentFresh = recordSql()
      const inserted = await generateEvents(COUNTED)
      fresh.push(sentFresh.length)
      restoreFetch()
      expect(inserted).toBeGreaterThanOrEqual(count)

      // A day on, every series' mark moves and no Monday 10:00 enters the window.
      vi.setSystemTime(new Date(NOW.getTime() + NEXT_DAY * MS_PER_DAY))
      const sentLater = recordSql()
      expect(await generateEvents(COUNTED)).toBe(0)
      later.push(sentLater.length)
      laterClaims.push(sentLater.filter((sql) => sql.startsWith(CLAIM_ONLY)).length)
      restoreFetch()

      vi.useRealTimers()
      await db.delete(events).where(eq(events.userId, COUNTED))
      await db.delete(eventSeries).where(eq(eventSeries.userId, COUNTED))
    }

    expect(fresh).toEqual(SERIES_COUNTS.map(() => SWEEP_STATEMENTS))
    expect(later).toEqual(SERIES_COUNTS.map(() => SWEEP_STATEMENTS))
    // Every series' mark moves in the one claim.
    expect(laterClaims).toEqual(SERIES_COUNTS.map(() => 1))
  })
})

async function seedRaceSeries(title: string, hour: number): Promise<string> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: RACED,
      title,
      freq: 'daily',
      startMinutes: hour * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    .returning({ id: eventSeries.id })
  return series!.id
}

async function startHoursOf(seriesId: string): Promise<Set<number>> {
  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(and(eq(events.userId, RACED), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt))
  return new Set(rows.map((row) => row.startAt!.getUTCHours()))
}

async function countOf(seriesId: string): Promise<number> {
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, NOW)))
  return rows.length
}

async function seriesOf(id: string): Promise<SeriesRow> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row!
}

describe('the batched write’s guard, series by series', () => {
  it('turns away only the series a rule edit changed before the write', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    const edited = await seedRaceSeries('Edited', RACE_START_HOUR)
    const steady = await seedRaceSeries('Steady', RACE_OTHER_HOUR)
    const edit = justBefore(GUARDED_INSERT, async () => {
      const result = await updateSeriesFor(RACED, {
        id: edited,
        startMinutes: RACE_EDITED_HOUR * MINUTES_PER_HOUR,
      })
      if (!('data' in result)) throw new Error('the rule edit was refused')
    })

    const total = await generateEvents(RACED)

    expect(edit()).toBe(true)
    // Only the edit's own rows: none at the hour the sweep planned from.
    expect(await startHoursOf(edited)).toEqual(new Set([RACE_EDITED_HOUR]))
    expect(await startHoursOf(steady)).toEqual(new Set([RACE_OTHER_HOUR]))
    expect(total).toBe(await countOf(steady))
    expect(total).toBeGreaterThan(0)
  })

  it('moves only the unchanged series’ mark when one changed before the claim', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    const changed = await seedRaceSeries('Changed', RACE_START_HOUR)
    const steady = await seedRaceSeries('Steady', RACE_OTHER_HOUR)
    await generateEvents(RACED)
    vi.setSystemTime(new Date(NOW.getTime() + MS_PER_HOUR))
    const steadyBefore = await seriesOf(steady)
    let edited: SeriesRow | undefined
    const edit = justBefore(CLAIM_ONLY, async () => {
      const result = await updateSeriesFor(RACED, { id: changed, title: 'Changed again' })
      if (!('data' in result)) throw new Error('the edit was refused')
      edited = await seriesOf(changed)
    })

    expect(await generateEvents(RACED)).toBe(0)

    expect(edit()).toBe(true)
    const changedAfter = await seriesOf(changed)
    expect(changedAfter.generatedThrough).toEqual(edited!.generatedThrough)
    expect(changedAfter.updatedAt).toEqual(edited!.updatedAt)
    const steadyAfter = await seriesOf(steady)
    expect(steadyAfter.generatedThrough!.getTime()).toBe(
      steadyBefore.generatedThrough!.getTime() + MS_PER_HOUR,
    )
    expect(steadyAfter.updatedAt).toEqual(steadyBefore.updatedAt)
  })
})

const SERIES_CHECK = 'event_series_weekly_target_range'
const CHECK_VIOLATION = '23514'
/** A weekly target 0062's CHECK refuses, as a row stored before it may hold. */
const LEGACY_WEEKLY_TARGET = 0
const FAILED = 'Series generation failed: the series was left as it was'
const HORIZON_WEEKS = 8
/**
 * A mark a day short of the window's end (a Monday noon): a Wednesday series
 * marked there has no slot due, but its mark moves, so it goes in the
 * mark-only claim.
 */
const NEARLY_THROUGH = new Date(NOW.getTime() + HORIZON_WEEKS * MS_PER_WEEK - MS_PER_DAY)

interface LegacySeeds {
  readonly goodInserting: readonly string[]
  readonly goodMarkOnly: string
  readonly badInserting: string
  readonly badMarkOnly: string
}

/**
 * Two series stored before 0062 with a weekly target its CHECK refuses: one
 * with rows due (the inserting claim) and one marked nearly through the
 * window (the mark-only claim), each beside good ones of its kind. The CHECK
 * is taken off for their insert and put back NOT VALID by 0062's own
 * statements, as a database migrated over such rows holds it.
 */
async function seedWithLegacyRows(): Promise<LegacySeeds> {
  const series = (title: string, weekday: number, hour: number) => ({
    userId: BROKEN,
    title,
    freq: 'weekly' as const,
    weekdays: [weekday],
    startMinutes: hour * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  const legacy = { tracked: true, weeklyTarget: LEGACY_WEEKLY_TARGET }
  const good = await db
    .insert(eventSeries)
    .values([
      series('Good early', MONDAY, RACE_START_HOUR),
      series('Good late', MONDAY, RACE_OTHER_HOUR),
      {
        ...series('Good, nearly through', WEDNESDAY, RACE_START_HOUR),
        generatedThrough: NEARLY_THROUGH,
      },
    ])
    .returning({ id: eventSeries.id })
  await db.execute(sql`ALTER TABLE "event_series" DROP CONSTRAINT ${sql.identifier(SERIES_CHECK)}`)
  try {
    const bad = await db
      .insert(eventSeries)
      .values([
        { ...series('Legacy target', MONDAY, RACE_EDITED_HOUR), ...legacy },
        {
          ...series('Legacy target, nearly through', WEDNESDAY, RACE_EDITED_HOUR),
          ...legacy,
          generatedThrough: NEARLY_THROUGH,
        },
      ])
      .returning({ id: eventSeries.id })
    return {
      goodInserting: [good[0]!.id, good[1]!.id],
      goodMarkOnly: good[2]!.id,
      badInserting: bad[0]!.id,
      badMarkOnly: bad[1]!.id,
    }
  } finally {
    await runStatements(migrationStatements('0062_weekly_target_check'))
  }
}

describe('a series whose own write fails', () => {
  it('costs only itself in each claim: the rest generate and move their marks, and it is reported', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    const seeded = await seedWithLegacyRows()
    const reported = vi.spyOn(logger, 'error')
    const sent = recordSql()

    const total = await generateEvents(BROKEN)

    // Each claim's shared statement failed, then went again one series at a time.
    expect(sent.filter((text) => text.startsWith(GUARDED_INSERT))).toHaveLength(1 + 3)
    expect(sent.filter((text) => text.startsWith(CLAIM_ONLY))).toHaveLength(1 + 2)
    const counts = await Promise.all(seeded.goodInserting.map(countOf))
    expect(counts.every((count) => count > 0)).toBe(true)
    expect(total).toBe(counts.reduce((sum, count) => sum + count, 0))
    expect((await seriesOf(seeded.goodMarkOnly)).generatedThrough).toEqual(
      resolveGenerationWindow(NOW).to,
    )
    // The bad ones are left as they were.
    expect(await countOf(seeded.badInserting)).toBe(0)
    expect((await seriesOf(seeded.badInserting)).generatedThrough).toBeNull()
    expect((await seriesOf(seeded.badMarkOnly)).generatedThrough).toEqual(NEARLY_THROUGH)
    // Each reported once, by its id, its error as the logger's allowlist keeps it.
    expect(reported).toHaveBeenCalledTimes(2)
    for (const seriesId of [seeded.badInserting, seeded.badMarkOnly]) {
      expect(reported).toHaveBeenCalledWith({ seriesId, error: expect.anything() }, FAILED)
    }
    for (const [fields] of reported.mock.calls) {
      const logged = JSON.stringify(serializeLoggedError((fields as { error: unknown }).error))
      expect(logged).toContain(CHECK_VIOLATION)
      expect(logged).toContain(SERIES_CHECK)
      expect(logged).not.toContain('Legacy target')
    }
  })
})
