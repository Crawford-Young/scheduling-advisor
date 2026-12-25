import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "All in series" against a real Postgres, on series with and without day
// variants (cybond-specs#46, #853, docs/agents/series-and-habits.md):
// `updateSeriesOccurrencesFor` shifts each variant's own time with the series',
// keeps each row's own length on a plain move (a row generation ended at a
// spring-forward gap's end keeps its rule's length), sets one length on a
// length change, leaves a variant's own title on its weekday, and refuses a
// variant series' move to another day. The rows and the series row are read
// back after every call. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { SERIES_VARIANT_DAYS_ERROR, SERIES_VARIANT_SLOT_ERROR } from '@/lib/schemas/event-bulk'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { localWeekday, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '46000000-0000-4000-8000-0000000046c2'
const ZONE = 'Europe/Berlin'
const SUNDAY = 0
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const THURSDAY = 4
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const MONDAY_HOUR = 10
const LATE_MONDAY_MINUTES = 23 * MINUTES_PER_HOUR + 30
const DURATION_MIN = 30
const MONDAY_DURATION_MIN = 45
const LONGER_DURATION_MIN = 60
const MS_PER_MINUTE = 60_000
const MS_PER_SECOND = 1000
const EXTRA_SECONDS = 20
const SECONDS_PER_MINUTE = 60
const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const DAYS_PER_WEEK = 7
/** How many upcoming weeks a sweep must give, at least, past the cut-off mark. */
const MIN_GENERATED_WEEKS = 3
/** The week of Berlin's spring-forward Sunday, 2026-03-29: the app's clock, a Wednesday. */
const GAP_WEEK_NOW = '2026-03-25T12:00:00.000Z'
/** Sunday's own 02:30, skipped that night, and where generation puts it: 03:00 CEST. */
const GAP_SUNDAY_MINUTES = 2 * MINUTES_PER_HOUR + 30
const GAP_END = '2026-03-29T01:00:00.000Z'
/** 02:45 typed on that row: a quarter of an hour after Sunday's own start. */
const GAP_MOVE_MIN = 15
const TYPED_SUNDAY_MINUTES = GAP_SUNDAY_MINUTES + GAP_MOVE_MIN

interface Row {
  readonly id: string
  readonly title: string
  readonly description: string | null
  readonly startAt: Date
  readonly endAt: Date
  readonly status: string
  readonly updatedAt: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-46c2@example.test', name: 'Owner', username: 'pg_46c2' })
})

beforeEach(async () => {
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  vi.useRealTimers()
})

function weekdayOf(instant: Date): number {
  const wc = zonedWallClock(ZONE, instant)
  return localWeekday(wc.year, wc.month, wc.day)
}

/** Minutes after local midnight in the series' zone. */
function minutesOf(instant: Date): number {
  const wc = zonedWallClock(ZONE, instant)
  return wc.hour * MINUTES_PER_HOUR + wc.minute
}

function lengthOf(row: Row): number {
  return (row.endAt.getTime() - row.startAt.getTime()) / MS_PER_MINUTE
}

/** A weekly Monday and Wednesday 09:00 Berlin series of 30 minutes, through the app's own create. */
async function seedSeries(): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Gym',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** Sets the Monday variant through the app's own series edit, which rebuilds Mondays. */
async function setMondayVariant(
  seriesId: string,
  variant: { startMinutes?: number; durationMin?: number },
): Promise<void> {
  const updated = await updateSeriesFor(OWNER, {
    id: seriesId,
    dayVariants: [{ weekday: MONDAY, ...variant }],
  })
  if (!('data' in updated)) throw new Error('the variant was not stored')
}

async function rowsOf(seriesId: string): Promise<Row[]> {
  return db
    .select({
      id: events.id,
      title: events.title,
      description: events.description,
      startAt: events.startAt,
      endAt: events.endAt,
      status: events.status,
      updatedAt: events.updatedAt,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt)) as Promise<Row[]>
}

async function upcomingOn(seriesId: string, weekday: number): Promise<Row[]> {
  const now = Date.now()
  return (await rowsOf(seriesId)).filter(
    (row) =>
      row.status === 'pending' && row.startAt.getTime() > now && weekdayOf(row.startAt) === weekday,
  )
}

async function seriesRow(seriesId: string): Promise<typeof eventSeries.$inferSelect> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  if (!series) throw new Error('the series row is gone')
  return series
}

/** `row` moved by `shiftMs`, `lengthMin` long, as the calendar sends an "All in series" move. */
function moved(row: Row, shiftMs: number, lengthMin: number): { startAt: string; endAt: string } {
  const start = row.startAt.getTime() + shiftMs
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + lengthMin * MS_PER_MINUTE).toISOString(),
  }
}

describe('"All in series" moves day variants with the series (cybond-specs#46)', () => {
  it('a +1h move with a Monday 10:00 variant leaves Mondays at 11:00, now and when generated later', async () => {
    const seriesId = await seedSeries()
    await setMondayVariant(seriesId, { startMinutes: MONDAY_HOUR * MINUTES_PER_HOUR })
    const [edited, , third] = await upcomingOn(seriesId, MONDAY)
    // Generated only through the Tuesday after the third Monday, so the sweep
    // below generates the later weeks from the moved rule.
    const mark = new Date(third!.startAt.getTime() + MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, seriesId), gt(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, seriesId))

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_HOUR, DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    const elevenOClock = (MONDAY_HOUR + 1) * MINUTES_PER_HOUR
    const tenOClock = (START_HOUR + 1) * MINUTES_PER_HOUR
    expect((await upcomingOn(seriesId, MONDAY)).map((row) => minutesOf(row.startAt))).toEqual([
      elevenOClock,
      elevenOClock,
      elevenOClock,
    ])
    expect(
      (await upcomingOn(seriesId, WEDNESDAY)).every((row) => minutesOf(row.startAt) === tenOClock),
    ).toBe(true)
    const series = await seriesRow(seriesId)
    expect(series.startMinutes).toBe(tenOClock)
    expect(series.dayVariants).toEqual([{ weekday: MONDAY, startMinutes: elevenOClock }])

    await generateEvents(OWNER)

    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(MIN_GENERATED_WEEKS)
    expect(mondays.every((row) => minutesOf(row.startAt) === elevenOClock)).toBe(true)
    const gaps = mondays
      .slice(1)
      .map((row, i) => row.startAt.getTime() - mondays[i]!.startAt.getTime())
    expect(gaps.every((gap) => Math.abs(gap - DAYS_PER_WEEK * MS_PER_DAY) <= MS_PER_HOUR)).toBe(
      true,
    )
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    expect(wednesdays.length).toBeGreaterThan(MIN_GENERATED_WEEKS)
    expect(wednesdays.every((row) => minutesOf(row.startAt) === tenOClock)).toBe(true)
  })

  it('a plain move keeps each row its own length and the variant its own', async () => {
    const seriesId = await seedSeries()
    await setMondayVariant(seriesId, {
      startMinutes: MONDAY_HOUR * MINUTES_PER_HOUR,
      durationMin: MONDAY_DURATION_MIN,
    })
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_HOUR, DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(1)
    expect(
      mondays.every((row) => minutesOf(row.startAt) === (MONDAY_HOUR + 1) * MINUTES_PER_HOUR),
    ).toBe(true)
    expect(mondays.every((row) => lengthOf(row) === MONDAY_DURATION_MIN)).toBe(true)
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    expect(wednesdays.every((row) => lengthOf(row) === DURATION_MIN)).toBe(true)
    const series = await seriesRow(seriesId)
    expect(series.durationMin).toBe(DURATION_MIN)
    expect(series.dayVariants).toEqual([
      {
        weekday: MONDAY,
        startMinutes: (MONDAY_HOUR + 1) * MINUTES_PER_HOUR,
        durationMin: MONDAY_DURATION_MIN,
      },
    ])
  })

  it('a length change gives every row the new length and clears the variant lengths', async () => {
    const seriesId = await seedSeries()
    await setMondayVariant(seriesId, {
      startMinutes: MONDAY_HOUR * MINUTES_PER_HOUR,
      durationMin: MONDAY_DURATION_MIN,
    })
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_HOUR, LONGER_DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    const rows = [
      ...(await upcomingOn(seriesId, MONDAY)),
      ...(await upcomingOn(seriesId, WEDNESDAY)),
    ]
    expect(rows.every((row) => lengthOf(row) === LONGER_DURATION_MIN)).toBe(true)
    const series = await seriesRow(seriesId)
    expect(series.durationMin).toBe(LONGER_DURATION_MIN)
    expect(series.dayVariants).toEqual([
      { weekday: MONDAY, startMinutes: (MONDAY_HOUR + 1) * MINUTES_PER_HOUR },
    ])
  })

  it('a title change keeps a Monday variant title; the rest take the new title and description', async () => {
    const seriesId = await seedSeries()
    const [monday] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Legs' })
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      fields: { title: 'Training', description: 'Warm up first' },
    })

    expect(result).toHaveProperty('data')
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(1)
    expect(mondays.every((row) => row.title === 'Legs')).toBe(true)
    // The variant names no description: Mondays take the series' new one.
    expect(mondays.every((row) => row.description === 'Warm up first')).toBe(true)
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    expect(wednesdays.every((row) => row.title === 'Training')).toBe(true)
    const series = await seriesRow(seriesId)
    expect(series.title).toBe('Training')
    expect(series.description).toBe('Warm up first')
    expect(series.dayVariants).toEqual([{ weekday: MONDAY, title: 'Legs' }])
  })

  it('a title change from a Monday with its own title renames Mondays too, keeping their time', async () => {
    const seriesId = await seedSeries()
    const [monday] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Legs' })
    const before = (await rowsOf(seriesId)).map(({ id, startAt, endAt }) => ({
      id,
      startAt,
      endAt,
    }))
    const stored = (await seriesRow(seriesId)).dayVariants

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: monday!.id,
      fields: { title: 'Training' },
    })

    expect(result).toHaveProperty('data')
    const after = await rowsOf(seriesId)
    expect(after.every((row) => row.title === 'Training')).toBe(true)
    expect(after.map(({ id, startAt, endAt }) => ({ id, startAt, endAt }))).toEqual(before)
    const series = await seriesRow(seriesId)
    expect(series.title).toBe('Training')
    expect(stored).toEqual([{ weekday: MONDAY, title: 'Legs' }])
    expect(series.dayVariants).toEqual([])
  })

  it("a slot typed on a Sunday row in the gap moves from Sunday's own start, not the row's (#616)", async () => {
    // Berlin skips 02:00-03:00 on Sunday 2026-03-29: Sunday's own 02:30 row
    // stands at the gap's end, 03:00 CEST (01:00Z), and so does 02:45.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(GAP_WEEK_NOW) })
    const created = await createSeriesFor(OWNER, {
      title: 'Swim',
      freq: 'weekly',
      weekdays: [SUNDAY, WEDNESDAY],
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: ZONE,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const seriesId = created.data.id
    const stored = await updateSeriesFor(OWNER, {
      id: seriesId,
      dayVariants: [{ weekday: SUNDAY, startMinutes: GAP_SUNDAY_MINUTES }],
    })
    if (!('data' in stored)) throw new Error('the variant was not stored')
    const [edited] = await upcomingOn(seriesId, SUNDAY)
    expect(edited!.startAt.toISOString()).toBe(GAP_END)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      startAt: GAP_END,
      endAt: new Date(Date.parse(GAP_END) + DURATION_MIN * MS_PER_MINUTE).toISOString(),
      allDay: false,
      wallClockSlot: { startMinutes: TYPED_SUNDAY_MINUTES, durationMin: DURATION_MIN },
    })

    // 15 minutes later from Sunday's 02:30, not 15 earlier from the row's 03:00.
    expect(result).toHaveProperty('data')
    const series = await seriesRow(seriesId)
    expect(series.startMinutes).toBe(START_HOUR * MINUTES_PER_HOUR + GAP_MOVE_MIN)
    expect(series.dayVariants).toEqual([{ weekday: SUNDAY, startMinutes: TYPED_SUNDAY_MINUTES }])
    const [gapSunday, ...sundays] = await upcomingOn(seriesId, SUNDAY)
    expect(gapSunday!.startAt.toISOString()).toBe(GAP_END)
    expect(sundays.length).toBeGreaterThan(0)
    expect(sundays.every((row) => minutesOf(row.startAt) === TYPED_SUNDAY_MINUTES)).toBe(true)
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    expect(wednesdays.length).toBeGreaterThan(0)
    expect(
      wednesdays.every(
        (row) => minutesOf(row.startAt) === START_HOUR * MINUTES_PER_HOUR + GAP_MOVE_MIN,
      ),
    ).toBe(true)
  })
})

describe('"All in series" on a series with no variants keeps each row its own length (#853)', () => {
  it('a plain move leaves a 30 min 20 s row exactly that long, and the rule at 30 minutes', async () => {
    const seriesId = await seedSeries()
    const [edited, odd] = await upcomingOn(seriesId, WEDNESDAY)
    const oddEnd = new Date(
      odd!.startAt.getTime() + DURATION_MIN * MS_PER_MINUTE + EXTRA_SECONDS * MS_PER_SECOND,
    )
    await db.update(events).set({ endAt: oddEnd }).where(eq(events.id, odd!.id))

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_HOUR, DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    const row = (await rowsOf(seriesId)).find((r) => r.id === odd!.id)!
    expect(minutesOf(row.startAt)).toBe((START_HOUR + 1) * MINUTES_PER_HOUR)
    expect(row.endAt.getTime() - row.startAt.getTime()).toBe(
      (DURATION_MIN * SECONDS_PER_MINUTE + EXTRA_SECONDS) * MS_PER_SECOND,
    )
    expect((await seriesRow(seriesId)).durationMin).toBe(DURATION_MIN)
  })

  it('a plain move of one row resized alone keeps the rule and the other rows at 30 minutes', async () => {
    const seriesId = await seedSeries()
    const [edited, other] = await upcomingOn(seriesId, WEDNESDAY)
    await db
      .update(events)
      .set({ endAt: new Date(edited!.startAt.getTime() + MONDAY_DURATION_MIN * MS_PER_MINUTE) })
      .where(eq(events.id, edited!.id))
    const resized = (await rowsOf(seriesId)).find((r) => r.id === edited!.id)!

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(resized, MS_PER_HOUR, MONDAY_DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    expect((await seriesRow(seriesId)).durationMin).toBe(DURATION_MIN)
    const rows = await rowsOf(seriesId)
    expect(lengthOf(rows.find((r) => r.id === other!.id)!)).toBe(DURATION_MIN)
    expect(lengthOf(rows.find((r) => r.id === edited!.id)!)).toBe(MONDAY_DURATION_MIN)
  })
})

describe('"All in series" keeps a skipped end where generation puts it on a plain move (#853)', () => {
  // New York skips 02:00-03:00 on Sunday 2026-03-08. A row whose end the gap
  // swallows is stored ending at the gap's end, 03:00 EDT, so its wall-clock
  // span is longer than the rule's length; a plain move keeps the rule's.
  const NY = 'America/New_York'
  /** The week of New York's spring-forward Sunday: the app's clock, a Wednesday. */
  const NY_GAP_WEEK_NOW = '2026-03-04T12:00:00.000Z'
  /** Sunday 2026-03-08 at 01:30 and 01:00 EST. */
  const NY_GAP_0130 = '2026-03-08T06:30:00.000Z'
  const NY_GAP_0100 = '2026-03-08T06:00:00.000Z'
  /** The gap's end, 03:00 EDT: where generation stores an end the skipped hour swallows. */
  const NY_GAP_END = '2026-03-08T07:00:00.000Z'
  const HALF_PAST_ONE = MINUTES_PER_HOUR + DURATION_MIN
  const TWO_HOURS_MIN = 2 * MINUTES_PER_HOUR

  /** A weekly New York series through the app's own create, with any day variants. */
  async function seedNewYork(
    weekdays: number[],
    startMinutes: number,
    durationMin: number,
    dayVariants: DayVariant[] = [],
  ): Promise<string> {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NY_GAP_WEEK_NOW) })
    const created = await createSeriesFor(OWNER, {
      title: 'Night shift',
      freq: 'weekly',
      weekdays,
      startMinutes,
      durationMin,
      timeZone: NY,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    if (dayVariants.length > 0) {
      const stored = await updateSeriesFor(OWNER, { id: created.data.id, dayVariants })
      if (!('data' in stored)) throw new Error('the variant was not stored')
    }
    return created.data.id
  }

  async function rowAt(seriesId: string, startAt: string): Promise<Row> {
    const row = (await rowsOf(seriesId)).find((r) => r.startAt.toISOString() === startAt)
    if (!row) throw new Error(`no row at ${startAt}`)
    return row
  }

  /** The first upcoming row after `after`, on the wall clock of New York's `weekday`. */
  async function nextOn(seriesId: string, weekday: number, after: string): Promise<Row> {
    const row = (await rowsOf(seriesId)).find((r) => {
      const wc = zonedWallClock(NY, r.startAt)
      return r.startAt > new Date(after) && localWeekday(wc.year, wc.month, wc.day) === weekday
    })
    if (!row) throw new Error('no later row on that weekday')
    return row
  }

  function span(row: Row): readonly [string, string] {
    return [row.startAt.toISOString(), row.endAt.toISOString()]
  }

  it.each([
    [
      '+1 h, to 03:00-03:30 EDT',
      MS_PER_HOUR,
      ['2026-03-08T07:00:00.000Z', '2026-03-08T07:30:00.000Z'],
    ],
    [
      '-1 h, to 00:30-01:00 EST',
      -MS_PER_HOUR,
      ['2026-03-08T05:30:00.000Z', '2026-03-08T06:00:00.000Z'],
    ],
  ] as const)(
    'moves the 01:30 30-minute row, stored to the gap end, %s',
    async (_name, shiftMs, expected) => {
      const seriesId = await seedNewYork([SUNDAY], HALF_PAST_ONE, DURATION_MIN)
      const gapRow = await rowAt(seriesId, NY_GAP_0130)
      expect(gapRow.endAt.toISOString()).toBe(NY_GAP_END)
      const edited = await nextOn(seriesId, SUNDAY, NY_GAP_0130)

      const result = await updateSeriesOccurrencesFor(OWNER, {
        eventId: edited.id,
        ...moved(edited, shiftMs, DURATION_MIN),
      })

      expect(result).toHaveProperty('data')
      const after = (await rowsOf(seriesId)).find((r) => r.id === gapRow.id)!
      expect(span(after)).toEqual(expected)
      expect((await seriesRow(seriesId)).durationMin).toBe(DURATION_MIN)
    },
  )

  it('keeps the 01:00 120-minute row 120 wall-clock minutes, not its 60 real ones', async () => {
    const seriesId = await seedNewYork([SUNDAY], MINUTES_PER_HOUR, TWO_HOURS_MIN)
    const gapRow = await rowAt(seriesId, NY_GAP_0100)
    expect(gapRow.endAt.toISOString()).toBe(NY_GAP_END)
    const edited = await nextOn(seriesId, SUNDAY, NY_GAP_0100)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited.id,
      ...moved(edited, MS_PER_HOUR, TWO_HOURS_MIN),
    })

    // 02:00 is skipped, so it starts at 03:00 EDT and ends 120 minutes on, 05:00 EDT.
    expect(result).toHaveProperty('data')
    const after = (await rowsOf(seriesId)).find((r) => r.id === gapRow.id)!
    expect(span(after)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-08T09:00:00.000Z'])
    expect((await seriesRow(seriesId)).durationMin).toBe(TWO_HOURS_MIN)
  })

  it("keeps a Sunday variant's own 45 minutes on its gap row when a Wednesday row moves", async () => {
    const seriesId = await seedNewYork(
      [SUNDAY, WEDNESDAY],
      START_HOUR * MINUTES_PER_HOUR,
      DURATION_MIN,
      [{ weekday: SUNDAY, startMinutes: HALF_PAST_ONE, durationMin: MONDAY_DURATION_MIN }],
    )
    const gapRow = await rowAt(seriesId, NY_GAP_0130)
    expect(gapRow.endAt.toISOString()).toBe(NY_GAP_END)
    const edited = await nextOn(seriesId, WEDNESDAY, NY_GAP_WEEK_NOW)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited.id,
      ...moved(edited, MS_PER_HOUR, DURATION_MIN),
    })

    // Sunday's 02:30 is skipped: 03:00 EDT, and the variant's 45 minutes on.
    expect(result).toHaveProperty('data')
    const after = (await rowsOf(seriesId)).find((r) => r.id === gapRow.id)!
    expect(span(after)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-08T07:45:00.000Z'])
  })

  describe('the 01:30 30-minute gap row itself, edited at 03:30 EDT (#917)', () => {
    /** 03:30 EDT on 2026-03-08, where the gap row is dropped or typed. */
    const NY_0330_EDT = '2026-03-08T07:30:00.000Z'
    const HALF_PAST_THREE = 3 * MINUTES_PER_HOUR + DURATION_MIN
    /** A Sunday row resized on its own, longer than the rule. */
    const RESIZED_MIN = 50
    /** What the dialog shows for the gap row, 01:30 EST to 03:00 EDT, and keeps when typed. */
    const SHOWN_MIN = 90

    interface Seeded {
      readonly seriesId: string
      readonly gapRow: Row
      readonly resized: Row
    }

    /** Sundays and Wednesdays at 01:30 for 30 minutes, Wednesdays 45, one Sunday resized to 50. */
    async function seedGapSeries(): Promise<Seeded> {
      const seriesId = await seedNewYork([SUNDAY, WEDNESDAY], HALF_PAST_ONE, DURATION_MIN, [
        { weekday: WEDNESDAY, durationMin: MONDAY_DURATION_MIN },
      ])
      const gapRow = await rowAt(seriesId, NY_GAP_0130)
      expect(gapRow.endAt.toISOString()).toBe(NY_GAP_END)
      const resized = await nextOn(seriesId, SUNDAY, NY_GAP_0130)
      await db
        .update(events)
        .set({ endAt: new Date(resized.startAt.getTime() + RESIZED_MIN * MS_PER_MINUTE) })
        .where(eq(events.id, resized.id))
      return { seriesId, gapRow, resized }
    }

    function nyMinutesOf(instant: Date): number {
      const wc = zonedWallClock(NY, instant)
      return wc.hour * MINUTES_PER_HOUR + wc.minute
    }

    async function upcomingInNewYork(seriesId: string, weekday: number): Promise<Row[]> {
      return (await rowsOf(seriesId)).filter((row) => {
        const wc = zonedWallClock(NY, row.startAt)
        return (
          row.startAt > new Date(NY_GAP_WEEK_NOW) &&
          localWeekday(wc.year, wc.month, wc.day) === weekday
        )
      })
    }

    it('a drag that keeps its 30 real minutes is a plain move: every row and the rule keep their lengths', async () => {
      const { seriesId, gapRow, resized } = await seedGapSeries()

      const result = await updateSeriesOccurrencesFor(OWNER, {
        eventId: gapRow.id,
        startAt: NY_0330_EDT,
        endAt: new Date(Date.parse(NY_0330_EDT) + DURATION_MIN * MS_PER_MINUTE).toISOString(),
      })

      expect(result).toHaveProperty('data')
      const rows = await rowsOf(seriesId)
      expect(span(rows.find((r) => r.id === gapRow.id)!)).toEqual([
        NY_0330_EDT,
        '2026-03-08T08:00:00.000Z',
      ])
      const resizedAfter = rows.find((r) => r.id === resized.id)!
      expect(nyMinutesOf(resizedAfter.startAt)).toBe(HALF_PAST_THREE)
      expect(lengthOf(resizedAfter)).toBe(RESIZED_MIN)
      const sundays = await upcomingInNewYork(seriesId, SUNDAY)
      const others = sundays.filter((r) => r.id !== gapRow.id && r.id !== resized.id)
      expect(others.length).toBeGreaterThan(0)
      expect(others.every((r) => nyMinutesOf(r.startAt) === HALF_PAST_THREE)).toBe(true)
      expect(others.every((r) => lengthOf(r) === DURATION_MIN)).toBe(true)
      const wednesdays = await upcomingInNewYork(seriesId, WEDNESDAY)
      expect(wednesdays.length).toBeGreaterThan(0)
      expect(wednesdays.every((r) => nyMinutesOf(r.startAt) === HALF_PAST_THREE)).toBe(true)
      expect(wednesdays.every((r) => lengthOf(r) === MONDAY_DURATION_MIN)).toBe(true)
      const series = await seriesRow(seriesId)
      expect(series.startMinutes).toBe(HALF_PAST_THREE)
      expect(series.durationMin).toBe(DURATION_MIN)
      expect(series.dayVariants).toEqual([{ weekday: WEDNESDAY, durationMin: MONDAY_DURATION_MIN }])
    })

    it('03:30-05:00 typed on it, the 90 minutes it shows, is a length change: every row and the rule take 90', async () => {
      const { seriesId, gapRow, resized } = await seedGapSeries()

      const result = await updateSeriesOccurrencesFor(OWNER, {
        eventId: gapRow.id,
        startAt: NY_0330_EDT,
        endAt: '2026-03-08T09:00:00.000Z',
      })

      expect(result).toHaveProperty('data')
      const rows = await rowsOf(seriesId)
      expect(span(rows.find((r) => r.id === gapRow.id)!)).toEqual([
        NY_0330_EDT,
        '2026-03-08T09:00:00.000Z',
      ])
      expect(lengthOf(rows.find((r) => r.id === resized.id)!)).toBe(SHOWN_MIN)
      const upcoming = [
        ...(await upcomingInNewYork(seriesId, SUNDAY)),
        ...(await upcomingInNewYork(seriesId, WEDNESDAY)),
      ]
      expect(upcoming.every((r) => nyMinutesOf(r.startAt) === HALF_PAST_THREE)).toBe(true)
      expect(upcoming.every((r) => lengthOf(r) === SHOWN_MIN)).toBe(true)
      const series = await seriesRow(seriesId)
      expect(series.startMinutes).toBe(HALF_PAST_THREE)
      expect(series.durationMin).toBe(SHOWN_MIN)
      expect(series.dayVariants).toEqual([])
    })
  })
})

describe('"All in series" refuses to move a variant series to another day (cybond-specs#46)', () => {
  it('a move a day later writes nothing', async () => {
    const seriesId = await seedSeries()
    await setMondayVariant(seriesId, { startMinutes: MONDAY_HOUR * MINUTES_PER_HOUR })
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)
    const rowsBefore = await rowsOf(seriesId)
    const seriesBefore = await seriesRow(seriesId)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_DAY, DURATION_MIN),
    })

    expect(result).toEqual({ error: SERIES_VARIANT_DAYS_ERROR })
    expect(await rowsOf(seriesId)).toEqual(rowsBefore)
    expect(await seriesRow(seriesId)).toEqual(seriesBefore)
  })

  it('a move that takes the Monday variant past midnight writes nothing, with its own refusal', async () => {
    const seriesId = await seedSeries()
    await setMondayVariant(seriesId, { startMinutes: LATE_MONDAY_MINUTES })
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)
    const rowsBefore = await rowsOf(seriesId)
    const seriesBefore = await seriesRow(seriesId)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_HOUR, DURATION_MIN),
    })

    expect(result).toEqual({ error: SERIES_VARIANT_SLOT_ERROR })
    expect(await rowsOf(seriesId)).toEqual(rowsBefore)
    expect(await seriesRow(seriesId)).toEqual(seriesBefore)
  })

  it('a series with no variants still moves to another day, as before', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited!.id,
      ...moved(edited!, MS_PER_DAY, DURATION_MIN),
    })

    expect(result).toHaveProperty('data')
    expect((await seriesRow(seriesId)).weekdays).toEqual([TUESDAY, THURSDAY])
    expect(await upcomingOn(seriesId, MONDAY)).toEqual([])
    expect(await upcomingOn(seriesId, WEDNESDAY)).toEqual([])
  })
})
