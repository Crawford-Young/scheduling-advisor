import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A rule edit that moves an IMPORTED series' time keeps Google's skipped days
// and override days (#518, docs/agents/google-import.md), against a real
// Postgres. Google's slots stand at the series' old time, so the edit matches
// them by their local day in the series' zone (the zone they were generated
// in), not by their instant: an EXDATE's or a cancelled instance's day stays
// empty at the new time, and an override's original day holds the override
// alone. Only `next/cache` and `server-only` are mocked; the series, the
// calendar and the links are seeded as the sync stores them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { ruleEditWindow, wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { generateEvents, planSeriesGeneration } from '@/server/generation'
import { generationOptions } from '@/server/google-import/plan'
import { importedFixedRows, importedSkipSlots } from '@/server/google-import/skip-slots'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '51800000-0000-4000-8000-000000000518'
const CAL = 'person@example.com'
const MASTER = 'gym0518'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const DURATION_MIN = 30
const START_MINUTES = 9 * 60
/** The edit: the series an hour later, 09:00 to 10:00. */
const EDITED_START_MINUTES = 10 * 60
const EDIT_MS = (EDITED_START_MINUTES - START_MINUTES) * MS_PER_MINUTE
/** Upcoming occurrences, counted from the first: days ahead, clear of today. */
const EXDATE_INDEX = 3
const CANCELLED_INDEX = 5
/** Google moved this instance to 15:00 the same day. */
const SAME_DAY_OVERRIDE_INDEX = 7
/** Google moved this instance to 15:00 the next day. */
const NEXT_DAY_OVERRIDE_INDEX = 9
const OVERRIDE_MOVE_MS = 6 * MS_PER_HOUR
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
const TUESDAY = 2
const DAYS_PER_WEEK = 7
/** Tuesdays at 20:00, kept through the zone edit. */
const EVENING_START_MINUTES = 20 * 60
const EVENING_HOUR = 20
/** The upcoming Tuesday Google skips, counted from the first. */
const ZONE_EXDATE_INDEX = 2
/** 02:30, which New York's spring-forward night skips: generated at 03:00 EDT. */
const GAP_START_MINUTES = 2 * 60 + 30
/** The spring-forward day's slot of a 02:30 rule: the gap's end, 03:00 EDT. */
const SPRING_EXDATE = new Date('2027-03-14T07:00:00Z')
/** Created so the spring-forward day lies inside the first window. */
const SPRING_CREATED_AT = new Date('2027-02-20T12:00:00Z')
/** 04:00 EST the day before, and 04:00 EDT the day after. */
const SPRING_DAY_BEFORE = new Date('2027-03-13T09:00:00Z')
const SPRING_DAY_AFTER = new Date('2027-03-15T08:00:00Z')
const SPRING_EDITED_START_MINUTES = 4 * 60
/** The sweep case (#569): created and edited here, so the edit generates through 2027-02-04. */
const SWEEP_EDITED_AT = new Date('2026-12-10T12:00:00Z')
/** Google's EXDATE, at the old 09:00, past the edit's mark. */
const SWEEP_EXDATE = new Date('2027-02-08T09:00:00Z')
/** Two weeks after the edit: the sweep's window reaches the EXDATE's day. */
const SWEEP_LATER_DAYS = 14

interface Occurrence {
  readonly id: string
  readonly startAt: Date
}

interface Seeded {
  readonly id: string
  readonly exdate: Date
  readonly cancelled: Date
  readonly sameDayOverrideId: string
  readonly nextDayOverrideSlot: Date
  readonly nextDayOverrideId: string
  readonly nextDayOverrideStart: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-skipdays@example.test', name: 'Owner', username: 'pg_skip' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt! }))
}

/** The series' pending starts on the UTC day of `instant`, as ISO strings. */
function startsOnUtcDayOf(rows: readonly Occurrence[], instant: Date): string[] {
  const day = Math.floor(instant.getTime() / MS_PER_DAY)
  return rows
    .filter((row) => Math.floor(row.startAt.getTime() / MS_PER_DAY) === day)
    .map((row) => row.startAt.toISOString())
}

async function moveRow(id: string, startAt: Date): Promise<void> {
  await db
    .update(events)
    .set({ startAt, endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE) })
    .where(eq(events.id, id))
}

/**
 * A daily 09:00 UTC series as a sync leaves an imported one: its master link
 * holds one EXDATE, one instance is cancelled, one is an override Google moved
 * to 15:00 the same day, and one an override Google moved to 15:00 the next
 * day. No occurrence sits on the three days Google skips; the override days
 * hold the override's event.
 */
async function seedImported(): Promise<Seeded> {
  const created = await createSeriesFor(OWNER, {
    title: 'Gym, edited an hour later',
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await pendingOf(id)
  const exdate = upcoming[EXDATE_INDEX]!
  const cancelled = upcoming[CANCELLED_INDEX]!
  const sameDay = upcoming[SAME_DAY_OVERRIDE_INDEX]!
  const nextDay = upcoming[NEXT_DAY_OVERRIDE_INDEX]!
  const nextDayOverrideStart = new Date(nextDay.startAt.getTime() + MS_PER_DAY + OVERRIDE_MOVE_MS)

  await db.delete(events).where(eq(events.id, exdate.id))
  await db.delete(events).where(eq(events.id, cancelled.id))
  await moveRow(sameDay.id, new Date(sameDay.startAt.getTime() + OVERRIDE_MOVE_MS))
  await moveRow(nextDay.id, nextDayOverrideStart)
  const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: MASTER,
      kind: 'series',
      seriesId: id,
      exdates: [exdate.startAt.toISOString()],
    },
    {
      ...link,
      googleEventId: `${MASTER}_cancelled`,
      kind: 'cancelled',
      seriesId: id,
      recurringEventId: MASTER,
      originalStartAt: cancelled.startAt,
    },
    {
      ...link,
      googleEventId: `${MASTER}_same`,
      kind: 'override',
      eventId: sameDay.id,
      recurringEventId: MASTER,
      originalStartAt: sameDay.startAt,
    },
    {
      ...link,
      googleEventId: `${MASTER}_next`,
      kind: 'override',
      eventId: nextDay.id,
      recurringEventId: MASTER,
      originalStartAt: nextDay.startAt,
    },
  ])
  return {
    id,
    exdate: exdate.startAt,
    cancelled: cancelled.startAt,
    sameDayOverrideId: sameDay.id,
    nextDayOverrideSlot: nextDay.startAt,
    nextDayOverrideId: nextDay.id,
    nextDayOverrideStart,
  }
}

describe('a rule edit that moves an imported series’ time keeps Google’s days (#518)', () => {
  it('leaves skipped days empty and an override’s day to the override alone', async () => {
    const seeded = await seedImported()
    const before = await pendingOf(seeded.id)
    const nextDay = new Date(seeded.nextDayOverrideSlot.getTime() + MS_PER_DAY)
    expect(startsOnUtcDayOf(before, nextDay)).toEqual([
      nextDay.toISOString(),
      seeded.nextDayOverrideStart.toISOString(),
    ])

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: EDITED_START_MINUTES,
    })

    expect(result).toHaveProperty('data')
    const after = await pendingOf(seeded.id)
    // Google skips these days: none gets the new time.
    expect(startsOnUtcDayOf(after, seeded.exdate)).toEqual([])
    expect(startsOnUtcDayOf(after, seeded.cancelled)).toEqual([])
    // The override moved within its day holds that day alone.
    const sameDay = after.filter((row) => row.id === seeded.sameDayOverrideId)
    expect(startsOnUtcDayOf(after, sameDay[0]!.startAt)).toEqual([
      sameDay[0]!.startAt.toISOString(),
    ])
    // The override moved to the next day leaves its own day empty, and the
    // next day keeps its own occurrence beside it, at the new time, as Google
    // holds both there.
    expect(startsOnUtcDayOf(after, seeded.nextDayOverrideSlot)).toEqual([])
    expect(startsOnUtcDayOf(after, nextDay)).toEqual([
      new Date(nextDay.getTime() + EDIT_MS).toISOString(),
      seeded.nextDayOverrideStart.toISOString(),
    ])
    // The edit did move the series: every other row stands at 10:00.
    const linked = new Set([seeded.sameDayOverrideId, seeded.nextDayOverrideId])
    const rebuilt = after.filter((row) => !linked.has(row.id))
    expect(rebuilt.length).toBeGreaterThan(NEXT_DAY_OVERRIDE_INDEX)
    for (const row of rebuilt) {
      expect(row.startAt.getTime() % MS_PER_DAY).toBe(EDITED_START_MINUTES * MS_PER_MINUTE)
    }
    expect(startsOnUtcDayOf(after, new Date(seeded.exdate.getTime() + MS_PER_DAY))).toEqual([
      new Date(seeded.exdate.getTime() + MS_PER_DAY + EDIT_MS).toISOString(),
    ])
  })

  it('leaves the spring-forward day empty when a 02:30 rule moves to 04:00', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SPRING_CREATED_AT })
    const created = await createSeriesFor(OWNER, {
      title: 'Run at 02:30, edited to 04:00',
      freq: 'daily',
      startMinutes: GAP_START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: NEW_YORK,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const skipped = (await pendingOf(id)).find(
      (row) => row.startAt.getTime() === SPRING_EXDATE.getTime(),
    )
    await db.delete(events).where(eq(events.id, skipped!.id))
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: `${MASTER}spring`,
      kind: 'series',
      seriesId: id,
      exdates: [SPRING_EXDATE.toISOString()],
    })

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: SPRING_EDITED_START_MINUTES,
    })

    expect(result).toHaveProperty('data')
    const after = await pendingOf(id)
    expect(startsOnUtcDayOf(after, SPRING_EXDATE)).toEqual([])
    expect(startsOnUtcDayOf(after, SPRING_DAY_BEFORE)).toEqual([SPRING_DAY_BEFORE.toISOString()])
    expect(startsOnUtcDayOf(after, SPRING_DAY_AFTER)).toEqual([SPRING_DAY_AFTER.toISOString()])
  })

  it('keeps Google’s skipped date empty when the edit moves the series to another zone', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Class, Tuesdays at 20:00',
      freq: 'weekly',
      weekdays: [TUESDAY],
      startMinutes: EVENING_START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: NEW_YORK,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const exdate = (await pendingOf(id))[ZONE_EXDATE_INDEX]!
    await db.delete(events).where(eq(events.id, exdate.id))
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: `${MASTER}zone`,
      kind: 'series',
      seriesId: id,
      exdates: [exdate.startAt.toISOString()],
    })

    // The same Tuesday 20:00, now in Tokyo: 13 or 14 hours earlier.
    const result = await updateSeriesFor(OWNER, { id, timeZone: TOKYO })

    expect(result).toHaveProperty('data')
    const tuesday = zonedWallClock(NEW_YORK, exdate.startAt)
    const sameDate = (weeks: number): Date =>
      wallClockToUtc(
        TOKYO,
        tuesday.year,
        tuesday.month,
        tuesday.day + weeks * DAYS_PER_WEEK,
        EVENING_HOUR,
        0,
        0,
        0,
      )
    const starts = (await pendingOf(id)).map((row) => row.startAt.toISOString())
    expect(starts).not.toContain(sameDate(0).toISOString())
    expect(starts).toContain(sameDate(-1).toISOString())
    expect(starts).toContain(sameDate(1).toISOString())
  })
})

describe('a later sweep keeps Google’s days after a rule edit moved the time (#569)', () => {
  it('leaves a skipped day past the edit’s mark empty at the new time', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SWEEP_EDITED_AT })
    const created = await createSeriesFor(OWNER, {
      title: 'Swim, edited an hour later',
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: `${MASTER}sweep`,
      kind: 'series',
      seriesId: id,
      exdates: [SWEEP_EXDATE.toISOString()],
    })
    const edited = await updateSeriesFor(OWNER, { id, startMinutes: EDITED_START_MINUTES })
    expect(edited).toHaveProperty('data')
    // The edit's window ends before the EXDATE's day: the sweep reaches it.
    expect(startsOnUtcDayOf(await pendingOf(id), SWEEP_EXDATE)).toEqual([])
    const dayBefore = new Date(SWEEP_EXDATE.getTime() - MS_PER_DAY)
    expect(startsOnUtcDayOf(await pendingOf(id), dayBefore)).toEqual([])

    vi.setSystemTime(new Date(SWEEP_EDITED_AT.getTime() + SWEEP_LATER_DAYS * MS_PER_DAY))
    await generateEvents(OWNER)

    const after = await pendingOf(id)
    expect(startsOnUtcDayOf(after, SWEEP_EXDATE)).toEqual([])
    const dayAfter = new Date(SWEEP_EXDATE.getTime() + MS_PER_DAY)
    expect(startsOnUtcDayOf(after, dayBefore)).toEqual([
      new Date(dayBefore.getTime() + EDIT_MS).toISOString(),
    ])
    expect(startsOnUtcDayOf(after, dayAfter)).toEqual([
      new Date(dayAfter.getTime() + EDIT_MS).toISOString(),
    ])
  })
})

describe('known limit: Google changed the time and kept an old-time exception (#569, #575)', () => {
  // Pins today's behaviour, not a requirement. On a series with no first start,
  // nothing stored tells a Google-side time change from a Cybond edit, so the
  // sweep keys this stale slot's day too, while the sync's rebuild (instants
  // alone) fills that day at the new time. A series the sync writes carries
  // Google's DTSTART as its first start, so since #756 the sweep fills it too.
  // #575 verifies whether Google keeps such an exception at all.
  it('the sync plan fills the stale slot’s day and the sweep past its window leaves it empty', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SWEEP_EDITED_AT })
    // The series as the sync writes it from Google: the rule already at 10:00.
    const created = await createSeriesFor(OWNER, {
      title: 'Swim, moved in Google',
      freq: 'daily',
      startMinutes: EDITED_START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
    await db.insert(googleEventLinks).values([
      { ...link, googleEventId: `${MASTER}stale`, kind: 'series', seriesId: id, exdates: [] },
      {
        ...link,
        googleEventId: `${MASTER}stale_c`,
        kind: 'cancelled',
        seriesId: id,
        recurringEventId: `${MASTER}stale`,
        // Google's cancelled instance, still at the old 09:00.
        originalStartAt: SWEEP_EXDATE,
      },
    ])
    const newSlot = new Date(SWEEP_EXDATE.getTime() + EDIT_MS)

    const later = new Date(SWEEP_EDITED_AT.getTime() + SWEEP_LATER_DAYS * MS_PER_DAY)
    vi.setSystemTime(later)
    const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    if (!row) throw new Error('the series row is missing')
    const window = ruleEditWindow(later, row)
    const slots =
      (await importedSkipSlots(OWNER, importedFixedRows(OWNER))).get(id) ?? new Set<number>()
    const syncPlan = await planSeriesGeneration(
      { ...row, generatedThrough: null },
      later,
      window,
      generationOptions(
        { series: row, window, skipStartAtMs: slots, keptStartAtMs: new Set(), rebuild: true },
        later,
      ),
    )
    expect(syncPlan.rows.map((r) => r.startAt?.toISOString())).toContain(newSlot.toISOString())

    await generateEvents(OWNER)
    expect(startsOnUtcDayOf(await pendingOf(id), SWEEP_EXDATE)).toEqual([])
  })

  it('an anchored series, as the sync writes it, fills that day on the sweep (#756)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SWEEP_EDITED_AT })
    // Google's DTSTART at the new 10:00, stored as `starts_at`: the stale 09:00
    // exception is off Google's rule time, so it is no skipped slot at all.
    const anchor = new Date(SWEEP_EDITED_AT.getTime() + MS_PER_DAY - 2 * MS_PER_HOUR)
    const created = await createSeriesFor(OWNER, {
      title: 'Swim, moved in Google, imported',
      freq: 'daily',
      startMinutes: EDITED_START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      anchorStartAt: anchor,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
    await db.insert(googleEventLinks).values([
      { ...link, googleEventId: `${MASTER}anchored`, kind: 'series', seriesId: id, exdates: [] },
      {
        ...link,
        googleEventId: `${MASTER}anchored_c`,
        kind: 'cancelled',
        seriesId: id,
        recurringEventId: `${MASTER}anchored`,
        originalStartAt: SWEEP_EXDATE,
      },
    ])
    const [stored] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(stored?.startsAt).toEqual(anchor)

    vi.setSystemTime(new Date(SWEEP_EDITED_AT.getTime() + SWEEP_LATER_DAYS * MS_PER_DAY))
    expect((await importedSkipSlots(OWNER, importedFixedRows(OWNER))).get(id)).toEqual(new Set())
    await generateEvents(OWNER)
    expect(startsOnUtcDayOf(await pendingOf(id), SWEEP_EXDATE)).toEqual([
      new Date(SWEEP_EXDATE.getTime() + EDIT_MS).toISOString(),
    ])
  })
})
