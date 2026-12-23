import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Several times a day in one series, against a real Postgres (cybond-specs#58,
// docs/agents/series-and-habits.md): `updateSeriesFor` stores the extra times,
// numbers a new one itself, and rebuilds only the rows of the times that
// changed. The rows are read back after every call. Only `next/cache` and
// `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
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
import { SERIES_SLOTS_IMPORTED } from '@/lib/refusals'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '58000000-0000-4000-8000-000000000058'
const CAL = 'person58@example.com'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const WEDNESDAY = 3
const NINE = 540
const NOON = 720
const SIX_PM = 1080
const LENGTH = 30
const HORIZON_ROWS_PER_DAY = 8

interface Row {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly seriesSlot: number
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-58@example.test', name: 'Owner', username: 'pg_58' })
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

/** A weekly Monday and Wednesday 09:00 Berlin series. */
async function seedSeries(): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Stretch',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    startMinutes: NINE,
    durationMin: LENGTH,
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
      seriesSlot: events.seriesSlot,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt)) as Promise<Row[]>
}

async function save(id: string, fields: object): Promise<{ readonly error?: unknown }> {
  const result = await updateSeriesFor(OWNER, { id, ...fields })
  return 'error' in result ? { error: result.error } : {}
}

async function storedSeries(id: string): Promise<{ slots: unknown; dayVariants: unknown }> {
  const [row] = await db
    .select({ slots: eventSeries.slots, dayVariants: eventSeries.dayVariants })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return row!
}

/** Each row as its weekday, local minutes, slot and title, once each. */
function shape(rows: readonly Row[]): string[] {
  const lines = rows.map((row) => {
    const at = zonedWallClock(ZONE, row.startAt)
    const weekday = localWeekday(at.year, at.month, at.day)
    return `${weekday} ${at.hour * 60 + at.minute} #${row.seriesSlot} ${row.title}`
  })
  return [...new Set(lines)].sort()
}

const evening = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH, title: 'Evening' }

describe('saving extra times on a series', () => {
  it('adds a time and leaves every other row as it was, hand-moved ones too', async () => {
    const id = await seedSeries()
    const before = await rowsOf(id)
    const moved = before[2]!
    const movedTo = new Date(moved.startAt.getTime() + 60 * 60_000)
    await db.update(events).set({ startAt: movedTo }).where(eq(events.id, moved.id))

    expect(await save(id, { slots: [evening] })).toEqual({})

    const after = await rowsOf(id)
    const base = after.filter((row) => row.seriesSlot === 0)
    expect(base.map((row) => row.id)).toEqual(before.map((row) => row.id))
    expect(base.find((row) => row.id === moved.id)?.startAt).toEqual(movedTo)
    const added = after.filter((row) => row.seriesSlot === 1)
    expect(added.length).toBeGreaterThanOrEqual(before.length - 1)
    expect(shape(added)).toEqual([
      `${MONDAY} ${SIX_PM} #1 Evening`,
      `${WEDNESDAY} ${SIX_PM} #1 Evening`,
    ])
  })

  it('makes no second row when the sweep runs after the save', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const saved = (await rowsOf(id)).length
    expect(await generateEvents(OWNER)).toBe(0)
    expect(await rowsOf(id)).toHaveLength(saved)
  })

  it('adds a time on one weekday alone, with a title of that day', async () => {
    const id = await seedSeries()
    await save(id, {
      slots: [{ ...evening, weekdays: [MONDAY] }],
      dayVariants: [{ weekday: MONDAY, slot: 1, title: 'Late' }],
    })
    expect(shape(await rowsOf(id))).toEqual([
      `${MONDAY} ${SIX_PM} #1 Late`,
      `${MONDAY} ${NINE} #0 Stretch`,
      `${WEDNESDAY} ${NINE} #0 Stretch`,
    ])
  })

  it('removes a time: its upcoming rows go, one fixed or checked in stays, others are untouched', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const extra = (await rowsOf(id)).filter((row) => row.seriesSlot === 1)
    const [fixed, checked] = extra
    await db.update(events).set({ fixed: true }).where(eq(events.id, fixed!.id))
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: checked!.id, occurredAt: new Date(), results: [] })
    const base = (await rowsOf(id)).filter((row) => row.seriesSlot === 0)

    expect(await save(id, { slots: [] })).toEqual({})

    const after = await rowsOf(id)
    expect(after.filter((row) => row.seriesSlot === 0)).toEqual(base)
    expect(after.filter((row) => row.seriesSlot === 1).map((row) => row.id)).toEqual([
      fixed!.id,
      checked!.id,
    ])
  })

  it('gives a new time a number no kept row carries, and moves its variants with it', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const [kept] = (await rowsOf(id)).filter((row) => row.seriesSlot === 1)
    await db.update(events).set({ fixed: true }).where(eq(events.id, kept!.id))
    await save(id, { slots: [] })

    // The dialog knows no number but the ones it was shown: it sends 1 again.
    await save(id, {
      slots: [{ slot: 1, startMinutes: NOON, durationMin: LENGTH }],
      dayVariants: [{ weekday: MONDAY, slot: 1, title: 'Lunch' }],
    })

    expect(await storedSeries(id)).toEqual({
      slots: [{ slot: 2, startMinutes: NOON, durationMin: LENGTH }],
      dayVariants: [{ weekday: MONDAY, slot: 2, title: 'Lunch' }],
    })
    const rows = await rowsOf(id)
    expect(rows.filter((row) => row.seriesSlot === 1).map((row) => row.id)).toEqual([kept!.id])
    expect(shape(rows.filter((row) => row.seriesSlot === 2))).toEqual([
      `${MONDAY} ${NOON} #2 Lunch`,
      `${WEDNESDAY} ${NOON} #2 Stretch`,
    ])
  })

  it('moves the series own time and leaves the rows of the other one', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const extra = (await rowsOf(id)).filter((row) => row.seriesSlot === 1)
    expect(await save(id, { startMinutes: NOON })).toEqual({})
    const after = await rowsOf(id)
    expect(after.filter((row) => row.seriesSlot === 1)).toEqual(extra)
    expect(shape(after.filter((row) => row.seriesSlot === 0))).toEqual([
      `${MONDAY} ${NOON} #0 Stretch`,
      `${WEDNESDAY} ${NOON} #0 Stretch`,
    ])
  })

  it('renames a time on its upcoming rows, and the series on the rest', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const ids = (await rowsOf(id)).map((row) => row.id)
    await save(id, { title: 'Mobility', slots: [{ ...evening, title: 'Night' }] })
    const after = await rowsOf(id)
    expect(after.map((row) => row.id)).toEqual(ids)
    expect(shape(after)).toEqual([
      `${MONDAY} ${SIX_PM} #1 Night`,
      `${MONDAY} ${NINE} #0 Mobility`,
      `${WEDNESDAY} ${SIX_PM} #1 Night`,
      `${WEDNESDAY} ${NINE} #0 Mobility`,
    ])
  })

  it('drops a time and its variants with the last weekday it ran on', async () => {
    const id = await seedSeries()
    await save(id, {
      slots: [{ ...evening, weekdays: [MONDAY] }],
      dayVariants: [{ weekday: MONDAY, slot: 1, title: 'Late' }],
    })
    expect(await save(id, { weekdays: [WEDNESDAY] })).toEqual({})
    expect(await storedSeries(id)).toEqual({ slots: [], dayVariants: [] })
    expect(shape(await rowsOf(id))).toEqual([`${WEDNESDAY} ${NINE} #0 Stretch`])
  })

  it('refuses two times that start together, and writes nothing', async () => {
    const id = await seedSeries()
    const before = await rowsOf(id)
    const refused = await save(id, { slots: [{ ...evening, startMinutes: NINE }] })
    expect(refused.error).toMatchObject({ fieldErrors: { slots: [SERIES_SLOT_CLASH_ERROR] } })
    expect(await rowsOf(id)).toEqual(before)
    expect(await storedSeries(id)).toEqual({ slots: [], dayVariants: [] })
  })

  it('refuses a time on a series kept in step with Google', async () => {
    const id = await seedSeries()
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      googleEventId: 'g-58',
      kind: 'series',
      etag: '"1"',
      seriesId: id,
    })
    expect(await save(id, { slots: [evening] })).toEqual({ error: SERIES_SLOTS_IMPORTED })
    expect(await storedSeries(id)).toEqual({ slots: [], dayVariants: [] })
    // Everything else on it is saved as before.
    expect(await save(id, { title: 'Renamed' })).toEqual({})
  })

  it('makes both times of a day on a series created with two', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Stretch',
      freq: 'daily',
      startMinutes: NINE,
      durationMin: LENGTH,
      timeZone: ZONE,
      slots: [evening],
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const rows = await rowsOf(created.data.id)
    expect(rows.filter((row) => row.seriesSlot === 1).length).toBeGreaterThan(HORIZON_ROWS_PER_DAY)
    expect(new Set(shape(rows).map((line) => line.slice(2)))).toEqual(
      new Set([`${SIX_PM} #1 Evening`, `${NINE} #0 Stretch`]),
    )
  })
})
