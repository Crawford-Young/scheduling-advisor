import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "Every <Weekday>" against a real Postgres (cybond-specs#46,
// docs/agents/series-and-habits.md): `updateSeriesDayFor` writes one weekday's
// variant and reaches that weekday's upcoming rows alone, read on the series'
// own wall clock. A fill is one batch over the rows; a time change rebuilds
// that weekday alone. The rows are read back after every call. Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { localWeekday, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '46000000-0000-4000-8000-000000000046'
const CAL = 'person@example.com'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const MOVED_HOUR = 10
const NEW_BASE_HOUR = 8
/** Where a hand-moved row stands, off every slot of the series. */
const HAND_MOVED_HOUR = 11
const OFF_SLOT_HOUR = 14
const DURATION_MIN = 30
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const DAYS_PER_WEEK = 7
const MOVE_MS = (MOVED_HOUR - START_HOUR) * MINUTES_PER_HOUR * MS_PER_MINUTE

interface Row {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly status: string
  readonly updatedAt: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-46@example.test', name: 'Owner', username: 'pg_46' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

beforeEach(async () => {
  await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

function weekdayOf(instant: Date): number {
  const wc = zonedWallClock(ZONE, instant)
  return localWeekday(wc.year, wc.month, wc.day)
}

function hourOf(instant: Date): number {
  return zonedWallClock(ZONE, instant).hour
}

/** A weekly 09:00 Berlin series (Monday and Wednesday unless told) through the app's own create. */
async function seedSeries(weekdays: number[] = [MONDAY, WEDNESDAY]): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Gym',
    freq: 'weekly',
    weekdays,
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function rowsOf(seriesId: string): Promise<Row[]> {
  return db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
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

async function storedVariants(seriesId: string): Promise<unknown> {
  const [series] = await db
    .select({ dayVariants: eventSeries.dayVariants })
    .from(eventSeries)
    .where(eq(eventSeries.id, seriesId))
  return series?.dayVariants
}

/**
 * The Monday rows a fill or a rebuild must leave alone: one two weeks before
 * the first upcoming Monday (past, still pending) and the second upcoming
 * Monday marked completed. Answers their ids.
 */
async function seedPastAndCompleted(
  seriesId: string,
): Promise<{ past: string; completed: string }> {
  const [first, second] = await upcomingOn(seriesId, MONDAY)
  const pastStart = new Date(first!.startAt.getTime() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
  const [past] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title: 'Gym',
      startAt: pastStart,
      endAt: new Date(pastStart.getTime() + DURATION_MIN * MS_PER_MINUTE),
      status: 'pending',
    })
    .returning({ id: events.id })
  await db.update(events).set({ status: 'completed' }).where(eq(events.id, second!.id))
  return { past: past!.id, completed: second!.id }
}

async function rowById(id: string): Promise<Row | undefined> {
  const [row] = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      status: events.status,
      updatedAt: events.updatedAt,
    })
    .from(events)
    .where(eq(events.id, id))
  return row as Row | undefined
}

describe('updateSeriesDayFor on Postgres (cybond-specs#46)', () => {
  it('a Monday variant edit changes only Mondays, the edited row included', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    const wednesdaysBefore = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(1)
    expect(mondays.every((row) => row.title === 'Legs')).toBe(true)
    expect(await upcomingOn(seriesId, WEDNESDAY)).toEqual(wednesdaysBefore)
    expect(await storedVariants(seriesId)).toEqual([{ weekday: MONDAY, title: 'Legs' }])
  })

  it('past and completed rows are untouched by a fill and by a rebuild', async () => {
    const seriesId = await seedSeries()
    const { past, completed } = await seedPastAndCompleted(seriesId)
    const pastBefore = await rowById(past)
    const completedBefore = await rowById(completed)
    const [edited] = await upcomingOn(seriesId, MONDAY)

    await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })
    const [moved] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, {
      eventId: moved!.id,
      startAt: new Date(moved!.startAt.getTime() + MOVE_MS).toISOString(),
      endAt: new Date(
        moved!.startAt.getTime() + MOVE_MS + DURATION_MIN * MS_PER_MINUTE,
      ).toISOString(),
    })

    expect(await rowById(past)).toEqual(pastBefore)
    expect(await rowById(completed)).toEqual(completedBefore)
  })

  it('the variant time change rebuilds only that weekday', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    const mondayCount = (await upcomingOn(seriesId, MONDAY)).length
    const wednesdaysBefore = await upcomingOn(seriesId, WEDNESDAY)
    const [markBefore] = await db
      .select({ mark: eventSeries.generatedThrough })
      .from(eventSeries)
      .where(eq(eventSeries.id, seriesId))

    const result = await updateSeriesDayFor(OWNER, {
      eventId: edited!.id,
      startAt: new Date(edited!.startAt.getTime() + MOVE_MS).toISOString(),
      endAt: new Date(
        edited!.startAt.getTime() + MOVE_MS + DURATION_MIN * MS_PER_MINUTE,
      ).toISOString(),
    })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays).toHaveLength(mondayCount)
    expect(mondays.every((row) => hourOf(row.startAt) === MOVED_HOUR)).toBe(true)
    expect(await upcomingOn(seriesId, WEDNESDAY)).toEqual(wednesdaysBefore)
    expect(await storedVariants(seriesId)).toEqual([
      { weekday: MONDAY, startMinutes: MOVED_HOUR * MINUTES_PER_HOUR },
    ])
    const [markAfter] = await db
      .select({ mark: eventSeries.generatedThrough })
      .from(eventSeries)
      .where(eq(eventSeries.id, seriesId))
    expect(markAfter!.mark!.getTime()).toBeLessThanOrEqual(markBefore!.mark!.getTime())
  })

  it('a check-in is kept: the checked-in Monday keeps its id and slot, and takes the title', async () => {
    const seriesId = await seedSeries()
    const [edited, checked] = await upcomingOn(seriesId, MONDAY)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checked!.id,
      seriesId,
      occurredAt: checked!.startAt,
      results: [],
    })

    await updateSeriesDayFor(OWNER, {
      eventId: edited!.id,
      title: 'Legs',
      startAt: new Date(edited!.startAt.getTime() + MOVE_MS).toISOString(),
      endAt: new Date(
        edited!.startAt.getTime() + MOVE_MS + DURATION_MIN * MS_PER_MINUTE,
      ).toISOString(),
    })

    const kept = await rowById(checked!.id)
    expect(kept?.startAt).toEqual(checked!.startAt)
    expect(kept?.title).toBe('Legs')
    const [checkIn] = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(eq(checkIns.userId, OWNER))
    expect(checkIn?.eventId).toBe(checked!.id)
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.every((row) => row.title === 'Legs')).toBe(true)
    // As on any rule edit, a checked-in row holds its instant, not its day:
    // the new time stands beside it, and nothing lands on its own slot (#771).
    const sameDay = mondays.filter(
      (row) => Math.abs(row.startAt.getTime() - checked!.startAt.getTime()) < MS_PER_DAY,
    )
    expect(sameDay.map((row) => hourOf(row.startAt))).toEqual([START_HOUR, MOVED_HOUR])
  })

  it('renaming the series keeps the variant titles, and a rebuild generates them', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })

    const renamed = await updateSeriesFor(OWNER, { id: seriesId, title: 'Training' })
    expect(renamed).toHaveProperty('data')
    expect(await storedVariants(seriesId)).toEqual([{ weekday: MONDAY, title: 'Legs' }])

    // A whole-rule rebuild regenerates every weekday from the stored series.
    await updateSeriesFor(OWNER, { id: seriesId, startMinutes: NEW_BASE_HOUR * MINUTES_PER_HOUR })
    const mondays = await upcomingOn(seriesId, MONDAY)
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    expect(mondays.length).toBeGreaterThan(0)
    expect(mondays.every((row) => row.title === 'Legs')).toBe(true)
    expect(wednesdays.length).toBeGreaterThan(0)
    expect(wednesdays.every((row) => row.title === 'Training')).toBe(true)
  })
})

describe('updateSeriesFor: a Per day title alone fills its weekday (#887, cybond-specs#46)', () => {
  it('changes only the upcoming Mondays; past, completed and other weekdays keep theirs', async () => {
    const seriesId = await seedSeries()
    const { past, completed } = await seedPastAndCompleted(seriesId)
    // A check-in on the past Monday: a kept row, and not upcoming.
    const pastRow = (await rowById(past))!
    await checkIn(seriesId, pastRow)
    const pastBefore = await rowById(past)
    const completedBefore = await rowById(completed)
    const mondayIdsBefore = (await upcomingOn(seriesId, MONDAY)).map((row) => row.id)
    const wednesdaysBefore = await upcomingOn(seriesId, WEDNESDAY)

    const result = await updateSeriesFor(OWNER, {
      id: seriesId,
      dayVariants: [{ weekday: MONDAY, title: 'Legs' }],
    })

    expect(result).toHaveProperty('data')
    const mondays = await upcomingOn(seriesId, MONDAY)
    // Filled in place, nothing rebuilt: the same rows, all renamed.
    expect(mondays.map((row) => row.id)).toEqual(mondayIdsBefore)
    expect(mondays.length).toBeGreaterThan(1)
    expect(mondays.every((row) => row.title === 'Legs')).toBe(true)
    expect(await upcomingOn(seriesId, WEDNESDAY)).toEqual(wednesdaysBefore)
    expect(await rowById(past)).toEqual(pastBefore)
    expect(await rowById(completed)).toEqual(completedBefore)
    expect(await storedVariants(seriesId)).toEqual([{ weekday: MONDAY, title: 'Legs' }])
  })

  // #903, owner ruling: "Skip checked-in rows", as the series' own new title
  // skips them (#888).
  it('a checked-in upcoming Monday keeps its title; the other Mondays take the new one', async () => {
    const seriesId = await seedSeries()
    const [checked, ...others] = await upcomingOn(seriesId, MONDAY)
    await checkIn(seriesId, checked!)
    const checkedBefore = await rowById(checked!.id)

    const result = await updateSeriesFor(OWNER, {
      id: seriesId,
      dayVariants: [{ weekday: MONDAY, title: 'Legs' }],
    })

    expect(result).toHaveProperty('data')
    expect(await rowById(checked!.id)).toEqual(checkedBefore)
    expect(others.length).toBeGreaterThan(0)
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.map((row) => row.id)).toEqual([checked!.id, ...others.map((row) => row.id)])
    expect(mondays.slice(1).every((row) => row.title === 'Legs')).toBe(true)
  })

  // #903 (the #902 review): a rename that also drops Monday's own title gives
  // the Mondays the new series title through Monday's own fill, which skips
  // the checked-in Monday as the series' fill skips the checked-in Wednesday.
  it('a rename that drops Monday’s own title leaves every checked-in row as it was', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })
    const [checkedMonday] = await upcomingOn(seriesId, MONDAY)
    const [checkedWednesday] = await upcomingOn(seriesId, WEDNESDAY)
    await checkIn(seriesId, checkedMonday!)
    await checkIn(seriesId, checkedWednesday!)
    const mondayBefore = await rowById(checkedMonday!.id)
    const wednesdayBefore = await rowById(checkedWednesday!.id)

    const result = await updateSeriesFor(OWNER, {
      id: seriesId,
      title: 'Training',
      dayVariants: [{ weekday: MONDAY }],
    })

    expect(result).toHaveProperty('data')
    expect(mondayBefore?.title).toBe('Legs')
    expect(await rowById(checkedMonday!.id)).toEqual(mondayBefore)
    expect(await rowById(checkedWednesday!.id)).toEqual(wednesdayBefore)
    const rest = [
      ...(await upcomingOn(seriesId, MONDAY)).slice(1),
      ...(await upcomingOn(seriesId, WEDNESDAY)).slice(1),
    ]
    expect(rest.length).toBeGreaterThan(1)
    expect(rest.every((row) => row.title === 'Training')).toBe(true)
  })

  it('dropping the title again gives the upcoming Mondays the series’ own title back', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })

    // Monday sent bare: its variant goes, as the dialog sends a cleared day (#932).
    await updateSeriesFor(OWNER, { id: seriesId, dayVariants: [{ weekday: MONDAY }] })

    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(0)
    expect(mondays.every((row) => row.title === 'Gym')).toBe(true)
  })
})

// #888, owner ruling: "an Events-page base title/description edit fills
// upcoming pending rows of the series, like Per day; past and checked-in rows
// stay unchanged. (Completed rows also unchanged.)"
describe('updateSeriesFor: the series’ own new title fills its upcoming rows (#888)', () => {
  it('renames the upcoming rows in place; own-titled, checked-in, past and completed keep theirs', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, title: 'Legs' })
    const { past, completed } = await seedPastAndCompleted(seriesId)
    const [checked, ...others] = await upcomingOn(seriesId, WEDNESDAY)
    await checkIn(seriesId, checked!)
    const pastBefore = await rowById(past)
    const completedBefore = await rowById(completed)
    const checkedBefore = await rowById(checked!.id)
    const mondaysBefore = await upcomingOn(seriesId, MONDAY)

    const result = await updateSeriesFor(OWNER, { id: seriesId, title: 'Training' })

    expect(result).toHaveProperty('data')
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    // Filled in place, nothing rebuilt: the same rows.
    expect(wednesdays.map((row) => row.id)).toEqual([checked!.id, ...others.map((row) => row.id)])
    expect(others.length).toBeGreaterThan(0)
    expect(wednesdays.slice(1).every((row) => row.title === 'Training')).toBe(true)
    expect(await rowById(checked!.id)).toEqual(checkedBefore)
    expect(await upcomingOn(seriesId, MONDAY)).toEqual(mondaysBefore)
    expect(mondaysBefore.every((row) => row.title === 'Legs')).toBe(true)
    expect(await rowById(past)).toEqual(pastBefore)
    expect(await rowById(completed)).toEqual(completedBefore)
  })

  it('gives them a new description too, a Monday with its own and a checked-in row aside', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, description: 'Squats' })
    const [checked, ...others] = await upcomingOn(seriesId, WEDNESDAY)
    await checkIn(seriesId, checked!)

    const result = await updateSeriesFor(OWNER, { id: seriesId, description: 'Bring chalk' })

    expect(result).toHaveProperty('data')
    const mondays = (await upcomingOn(seriesId, MONDAY)).map((row) => row.id)
    const described = await db
      .select({ id: events.id, description: events.description })
      .from(events)
      .where(eq(events.seriesId, seriesId))
    const idsWith = (description: string | null): string[] =>
      described.filter((row) => row.description === description).map((row) => row.id)
    expect(others.length).toBeGreaterThan(0)
    expect(idsWith('Bring chalk').sort()).toEqual(others.map((row) => row.id).sort())
    expect(idsWith('Squats').sort()).toEqual(mondays.sort())
    expect(idsWith(null)).toEqual([checked!.id])
  })
})

/** `row`'s time moved an hour on, as the edit sends it. */
function movedTimes(row: Row): { startAt: string; endAt: string } {
  const start = row.startAt.getTime() + MOVE_MS
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + DURATION_MIN * MS_PER_MINUTE).toISOString(),
  }
}

/** The series' rows on the local day of `instant`, in the series' zone. */
async function rowsOnDayOf(seriesId: string, instant: Date): Promise<Row[]> {
  const day = zonedWallClock(ZONE, instant)
  return (await rowsOf(seriesId)).filter((row) => {
    const other = zonedWallClock(ZONE, row.startAt)
    return other.year === day.year && other.month === day.month && other.day === day.day
  })
}

describe('updateSeriesDayFor: a row moved on its own rebuilds the whole rule (cybond-specs#46)', () => {
  it('a Monday moved to Tuesday, then a Monday time edit: that week has one row, on Monday', async () => {
    const seriesId = await seedSeries()
    const [edited, second] = await upcomingOn(seriesId, MONDAY)
    const tuesday = new Date(second!.startAt.getTime() + MS_PER_DAY)
    await db
      .update(events)
      .set({ startAt: tuesday, endAt: new Date(tuesday.getTime() + DURATION_MIN * MS_PER_MINUTE) })
      .where(eq(events.id, second!.id))

    const result = await updateSeriesDayFor(OWNER, { eventId: edited!.id, ...movedTimes(edited!) })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const mondayAndTuesday = [
      ...(await rowsOnDayOf(seriesId, second!.startAt)),
      ...(await rowsOnDayOf(seriesId, tuesday)),
    ]
    expect(mondayAndTuesday).toHaveLength(1)
    expect(weekdayOf(mondayAndTuesday[0]!.startAt)).toBe(MONDAY)
    expect(hourOf(mondayAndTuesday[0]!.startAt)).toBe(MOVED_HOUR)
  })

  it('a Wednesday moved onto a Monday, then a Monday edit: that Wednesday is generated again', async () => {
    const seriesId = await seedSeries()
    const [edited, second] = await upcomingOn(seriesId, MONDAY)
    const wednesdayStart = second!.startAt.getTime() + 2 * MS_PER_DAY
    const wednesday = (await upcomingOn(seriesId, WEDNESDAY)).find(
      (row) => row.startAt.getTime() === wednesdayStart,
    )
    const onMonday = new Date(second!.startAt.getTime() + 3 * MINUTES_PER_HOUR * MS_PER_MINUTE)
    await db
      .update(events)
      .set({
        startAt: onMonday,
        endAt: new Date(onMonday.getTime() + DURATION_MIN * MS_PER_MINUTE),
      })
      .where(eq(events.id, wednesday!.id))

    await updateSeriesDayFor(OWNER, { eventId: edited!.id, ...movedTimes(edited!) })

    const wednesdays = await rowsOnDayOf(seriesId, new Date(wednesdayStart))
    expect(wednesdays.map((row) => row.startAt.getTime())).toEqual([wednesdayStart])
    const mondays = await rowsOnDayOf(seriesId, second!.startAt)
    expect(mondays.map((row) => hourOf(row.startAt))).toEqual([MOVED_HOUR])
  })
})

/** Moves `row` by hand to `hour` on the local day `days` after its own, keeping its length. */
async function handMove(row: Row, hour: number, days = 0): Promise<Date> {
  const start = new Date(
    row.startAt.getTime() + days * MS_PER_DAY + (hour - START_HOUR) * MS_PER_HOUR,
  )
  await db
    .update(events)
    .set({ startAt: start, endAt: new Date(start.getTime() + DURATION_MIN * MS_PER_MINUTE) })
    .where(eq(events.id, row.id))
  return start
}

async function checkIn(seriesId: string, row: Row): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: row.id, seriesId, occurredAt: row.startAt, results: [] })
}

describe('updateSeriesDayFor: kept rows never force the whole rebuild (cybond-specs#46)', () => {
  it('a checked-in Tuesday moved by hand to 11:00, then a Monday time edit: Tuesday gets no extra row', async () => {
    const seriesId = await seedSeries([MONDAY, TUESDAY])
    const [edited] = await upcomingOn(seriesId, MONDAY)
    const [tuesday] = await upcomingOn(seriesId, TUESDAY)
    await checkIn(seriesId, tuesday!)
    const movedTo = await handMove(tuesday!, HAND_MOVED_HOUR)

    const result = await updateSeriesDayFor(OWNER, { eventId: edited!.id, ...movedTimes(edited!) })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const onItsDay = await rowsOnDayOf(seriesId, movedTo)
    expect(onItsDay.map((row) => [row.id, hourOf(row.startAt)])).toEqual([
      [tuesday!.id, HAND_MOVED_HOUR],
    ])
  })

  it('a checked-in Monday kept at its old time: a later Monday edit still rebuilds Mondays alone', async () => {
    const seriesId = await seedSeries()
    const [edited, checked] = await upcomingOn(seriesId, MONDAY)
    await checkIn(seriesId, checked!)
    await updateSeriesDayFor(OWNER, { eventId: edited!.id, ...movedTimes(edited!) })
    const wednesdaysBefore = await upcomingOn(seriesId, WEDNESDAY)
    const again = (await rowById(edited!.id))!

    const result = await updateSeriesDayFor(OWNER, { eventId: again.id, ...movedTimes(again) })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    // A whole rebuild would have deleted and planned the Wednesdays again, under new ids.
    expect(await upcomingOn(seriesId, WEDNESDAY)).toEqual(wednesdaysBefore)
    expect((await rowById(checked!.id))?.startAt).toEqual(checked!.startAt)
  })
})

describe('updateSeriesDayFor: the edited row off its slot rebuilds the whole rule (cybond-specs#46)', () => {
  it('a Wednesday moved onto Monday 14:00, edited as every Monday at 10:00: its Wednesday comes back', async () => {
    const seriesId = await seedSeries()
    const [, second] = await upcomingOn(seriesId, MONDAY)
    const wednesdayStart = second!.startAt.getTime() + 2 * MS_PER_DAY
    const wednesday = (await upcomingOn(seriesId, WEDNESDAY)).find(
      (row) => row.startAt.getTime() === wednesdayStart,
    )!
    await handMove(wednesday, OFF_SLOT_HOUR, -2)
    const target = second!.startAt.getTime() + MOVE_MS

    const result = await updateSeriesDayFor(OWNER, {
      eventId: wednesday.id,
      startAt: new Date(target).toISOString(),
      endAt: new Date(target + DURATION_MIN * MS_PER_MINUTE).toISOString(),
    })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const mondays = await rowsOnDayOf(seriesId, second!.startAt)
    expect(mondays.map((row) => [row.id, hourOf(row.startAt)])).toEqual([
      [wednesday.id, MOVED_HOUR],
    ])
    const wednesdays = await rowsOnDayOf(seriesId, new Date(wednesdayStart))
    expect(wednesdays.map((row) => row.startAt.getTime())).toEqual([wednesdayStart])
  })
})

describe('updateSeriesDayFor: the edited row always moves (cybond-specs#46)', () => {
  type Keep = (seriesId: string, row: Row) => Promise<void>

  const keeps: [string, Keep, boolean][] = [
    [
      'fixed on its own, moved with allowFixed',
      async (_, row) => {
        await db.update(events).set({ fixed: true }).where(eq(events.id, row.id))
      },
      true,
    ],
    [
      'linked to Google',
      async (_, row) => {
        await db.insert(googleEventLinks).values({
          userId: OWNER,
          calendarId: CAL,
          googleEventId: 'g-46-edited',
          kind: 'event',
          eventId: row.id,
          etag: '"e1"',
        })
      },
      false,
    ],
    [
      'checked in',
      async (seriesId, row) => {
        await db.insert(checkIns).values({
          userId: OWNER,
          eventId: row.id,
          seriesId,
          occurredAt: row.startAt,
          results: [],
        })
      },
      false,
    ],
  ]

  it.each(keeps)(
    '%s: it keeps its id, moves, and stands alone on its day',
    async (_, keep, allowFixed) => {
      const seriesId = await seedSeries()
      const [edited] = await upcomingOn(seriesId, MONDAY)
      await keep(seriesId, edited!)

      const result = await updateSeriesDayFor(OWNER, {
        eventId: edited!.id,
        ...movedTimes(edited!),
        ...(allowFixed ? { allowFixed } : {}),
      })

      expect(result).toEqual({ data: { weekday: MONDAY } })
      const moved = await rowById(edited!.id)
      expect(moved?.startAt.getTime()).toBe(edited!.startAt.getTime() + MOVE_MS)
      const sameDay = await rowsOnDayOf(seriesId, edited!.startAt)
      expect(sameDay.map((row) => row.id)).toEqual([edited!.id])
    },
  )

  it('a past row moves and takes the title, and the upcoming Mondays follow', async () => {
    const seriesId = await seedSeries()
    const { past } = await seedPastAndCompleted(seriesId)
    const before = (await rowById(past))!

    const result = await updateSeriesDayFor(OWNER, {
      eventId: past,
      title: 'Legs',
      ...movedTimes(before),
    })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const moved = await rowById(past)
    expect(moved?.startAt.getTime()).toBe(before.startAt.getTime() + MOVE_MS)
    expect(moved?.title).toBe('Legs')
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(0)
    expect(mondays.every((row) => hourOf(row.startAt) === MOVED_HOUR)).toBe(true)
  })
})

// #888: an end in the middle of a day can leave a row past it on a weekday the
// scoped DELETE does not name; the rebuild takes it, as a whole one would.
describe('updateSeriesDayFor: a scoped rebuild leaves no row past the series’ end (#888)', () => {
  it('a Monday time edit deletes the Wednesday past the end and keeps the ones before it', async () => {
    const seriesId = await seedSeries()
    const [edited] = await upcomingOn(seriesId, MONDAY)
    const wednesdays = await upcomingOn(seriesId, WEDNESDAY)
    const past = wednesdays[2]!
    const until = new Date(past.startAt.getTime() - MS_PER_HOUR)
    await db
      .delete(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, past.startAt)))
    await db.update(eventSeries).set({ until }).where(eq(eventSeries.id, seriesId))

    const result = await updateSeriesDayFor(OWNER, {
      eventId: edited!.id,
      ...movedTimes(edited!),
    })

    expect(result).toHaveProperty('data')
    expect((await upcomingOn(seriesId, WEDNESDAY)).map((row) => row.id)).toEqual(
      wednesdays.slice(0, 2).map((row) => row.id),
    )
    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(1)
    expect(mondays.every((row) => hourOf(row.startAt) === MOVED_HOUR)).toBe(true)
  })
})

describe('updateSeriesDayFor: a scoped rebuild stops at the stored mark (cybond-specs#46)', () => {
  it('plans no Monday past the mark; the sweep then gives one Monday a week at the new time', async () => {
    const seriesId = await seedSeries()
    const [edited, , third] = await upcomingOn(seriesId, MONDAY)
    // Generated only through the Tuesday after the third Monday.
    const mark = new Date(third!.startAt.getTime() + MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, seriesId), gt(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, seriesId))

    await updateSeriesDayFor(OWNER, { eventId: edited!.id, ...movedTimes(edited!) })

    const pastTheMark = (await rowsOf(seriesId)).filter((row) => row.startAt > mark)
    expect(pastTheMark).toEqual([])

    await generateEvents(OWNER)

    const mondays = await upcomingOn(seriesId, MONDAY)
    expect(mondays.length).toBeGreaterThan(3)
    expect(mondays.every((row) => hourOf(row.startAt) === MOVED_HOUR)).toBe(true)
    const days = new Set(
      mondays.map((row) => {
        const wc = zonedWallClock(ZONE, row.startAt)
        return `${wc.year}-${wc.month}-${wc.day}`
      }),
    )
    expect(days.size).toBe(mondays.length)
    const gaps = mondays
      .slice(1)
      .map((row, i) => row.startAt.getTime() - mondays[i]!.startAt.getTime())
    expect(gaps.every((gap) => Math.abs(gap - DAYS_PER_WEEK * MS_PER_DAY) <= MS_PER_HOUR)).toBe(
      true,
    )
  })
})
