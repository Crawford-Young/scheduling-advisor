import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "Every <Weekday>" against a real Postgres (cybond-specs#46,
// docs/agents/series-and-habits.md): `updateSeriesDayFor` writes one weekday's
// variant and reaches that weekday's upcoming rows alone, read on the series'
// own wall clock. A fill is one batch over the rows; a time change rebuilds
// that weekday alone. The rows are read back after every call. Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, users } from '@/db/schema'
import { localWeekday, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '46000000-0000-4000-8000-000000000046'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const WEDNESDAY = 3
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const MOVED_HOUR = 10
const NEW_BASE_HOUR = 8
const DURATION_MIN = 30
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * MINUTES_PER_HOUR * MS_PER_MINUTE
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
})

beforeEach(async () => {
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

/** A weekly Monday and Wednesday 09:00 Berlin series through the app's own create. */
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
