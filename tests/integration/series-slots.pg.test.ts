import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Several times a day in one series, against a real Postgres (cybond-specs#58,
// docs/agents/series-and-habits.md): `updateSeriesFor` stores the extra times,
// numbers a new one itself, and rebuilds only the rows of the times that
// changed. The rows are read back after every call. Only `next/cache`,
// `server-only` and the session are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { localWeekday, zonedWallClock } from '@/lib/series-generation'
import { SERIES_SLOTS_IMPORTED, SERIES_TIMES_CHANGED } from '@/lib/refusals'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { SERIES_VARIANT_SLOT_ERROR } from '@/lib/schemas/event-bulk'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { generateEvents } from '@/server/generation'
import { getDueReminders } from '@/server/queries/reminders'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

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
  restoreFetch()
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

/** Saves `fields`; times sent alone go with the stored ones, as from a dialog just opened. */
async function save(id: string, fields: object): Promise<{ readonly error?: unknown }> {
  const expected =
    'slots' in fields && !('expectedSlots' in fields)
      ? { expectedSlots: (await storedSeries(id)).slots }
      : {}
  const result = await updateSeriesFor(OWNER, { id, ...expected, ...fields })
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

/** A series at 09:00 and 18:00, and its second upcoming Monday evening event. */
async function seedTwo(startMinutes = SIX_PM): Promise<{ id: string; edited: Row }> {
  const id = await seedSeries()
  expect(await save(id, { slots: [{ ...evening, startMinutes }] })).toEqual({})
  const mondays = (await rowsOf(id)).filter(
    (row) => row.seriesSlot === 1 && row.startAt.getUTCDay() === MONDAY,
  )
  return { id, edited: mondays[1]! }
}

describe('two times on one day', () => {
  const LEAD_MIN = 60
  const MINUTE_MS = 60_000
  /** Soon enough after the morning one that both lead times are open at once. */
  const second = { ...evening, startMinutes: NINE + LENGTH }

  it('are reminded of and checked in one by one', async () => {
    const id = await seedSeries()
    expect(await save(id, { slots: [second], remindMinutesBefore: LEAD_MIN })).toEqual({})
    await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    const late = (await rowsOf(id)).filter((row) => row.seriesSlot === 1)[1]!
    const early = (await rowsOf(id)).find(
      (row) => row.startAt.getTime() === late.startAt.getTime() - LENGTH * MINUTE_MS,
    )!
    const now = new Date(early.startAt.getTime() - MINUTE_MS)

    expect((await getDueReminders(now)).map((due) => due.id)).toEqual([early.id, late.id])

    const checkIn = (eventId: string, answer: string) =>
      saveDayCheckInFor(OWNER, { entries: [{ eventId, answer }] })
    expect(await checkIn(early.id, 'did')).not.toHaveProperty('error')
    // One's answer leaves the other asked about.
    expect((await getDueReminders(now)).map((due) => due.id)).toEqual([late.id])
    expect(await checkIn(late.id, 'didnt')).not.toHaveProperty('error')
    const saved = await db
      .select({ eventId: checkIns.eventId, seriesId: checkIns.seriesId })
      .from(checkIns)
      .where(eq(checkIns.userId, OWNER))
    expect(saved).toHaveLength(2)
    expect(saved).toEqual(
      expect.arrayContaining([
        { eventId: early.id, seriesId: id },
        { eventId: late.id, seriesId: id },
      ]),
    )
  })
})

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

  // No number is remembered once nothing holds it: the one case it comes back.
  it('gives a removed time’s number again only when no event was left behind', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    await save(id, { slots: [] })
    expect((await rowsOf(id)).filter((row) => row.seriesSlot === 1)).toEqual([])

    await save(id, { slots: [{ slot: 1, startMinutes: NOON, durationMin: LENGTH }] })

    expect(await storedSeries(id)).toMatchObject({ slots: [{ slot: 1, startMinutes: NOON }] })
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

  it('takes a time on a series Google no longer writes', async () => {
    const id = await seedSeries()
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      googleEventId: 'g-58-released',
      kind: 'series',
      state: 'detached',
      etag: '"1"',
      seriesId: id,
    })
    expect(await save(id, { slots: [evening] })).toEqual({})
    expect(await storedSeries(id)).toMatchObject({ slots: [evening] })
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

describe('editing one event of a series with two times a day', () => {
  const MS_PER_MINUTE = 60_000
  const HOUR = 60

  /** The edited event's times, its start moved by `minutes`. */
  function movedBy(row: Row, minutes: number, length = LENGTH): object {
    const start = row.startAt.getTime() + minutes * MS_PER_MINUTE
    return {
      eventId: row.id,
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + length * MS_PER_MINUTE).toISOString(),
    }
  }

  it('"All in series" moves both times by the same minutes', async () => {
    const { id, edited } = await seedTwo()

    const result = await updateSeriesOccurrencesFor(OWNER, movedBy(edited, HOUR))

    expect(result).toHaveProperty('data')
    expect(shape(await rowsOf(id))).toEqual([
      `${MONDAY} ${SIX_PM + HOUR} #1 Evening`,
      `${MONDAY} ${NINE + HOUR} #0 Stretch`,
      `${WEDNESDAY} ${SIX_PM + HOUR} #1 Evening`,
      `${WEDNESDAY} ${NINE + HOUR} #0 Stretch`,
    ])
    expect(await storedSeries(id)).toMatchObject({
      slots: [{ slot: 1, startMinutes: SIX_PM + HOUR, durationMin: LENGTH }],
    })
    // The rule matches the rows it moved: the sweep adds nothing beside them.
    const before = (await rowsOf(id)).length
    await generateEvents(OWNER)
    expect(await rowsOf(id)).toHaveLength(before)
  })

  it('"All in series" refuses a move that takes the other time past midnight', async () => {
    const late = 23 * HOUR
    const { id } = await seedTwo(late)
    const before = shape(await rowsOf(id))
    const morning = (await rowsOf(id)).filter((row) => row.seriesSlot === 0)[1]!

    const result = await updateSeriesOccurrencesFor(OWNER, movedBy(morning, 2 * HOUR))

    expect(result).toEqual({ error: SERIES_VARIANT_SLOT_ERROR })
    expect(shape(await rowsOf(id))).toEqual(before)
  })

  it('"All in series" leaves a new title off the time that has its own', async () => {
    const { id } = await seedTwo()
    const morning = (await rowsOf(id)).find((row) => row.seriesSlot === 0)!

    await updateSeriesOccurrencesFor(OWNER, { eventId: morning.id, fields: { title: 'Yoga' } })

    expect(shape(await rowsOf(id))).toEqual([
      `${MONDAY} ${SIX_PM} #1 Evening`,
      `${MONDAY} ${NINE} #0 Yoga`,
      `${WEDNESDAY} ${SIX_PM} #1 Evening`,
      `${WEDNESDAY} ${NINE} #0 Yoga`,
    ])
    expect(await storedSeries(id)).toMatchObject({ slots: [evening] })
  })

  it('"All in series" from a time with its own title renames that time too, not another', async () => {
    const { id, edited } = await seedTwo()
    const noon = { slot: 2, startMinutes: NOON, durationMin: LENGTH, title: 'Lunch' }
    expect(await save(id, { slots: [evening, noon] })).toEqual({})

    await updateSeriesOccurrencesFor(OWNER, { eventId: edited.id, fields: { title: 'Yoga' } })

    const renamed = (title: string): string[] => [
      `${MONDAY} ${SIX_PM} #1 ${title}`,
      `${MONDAY} ${NINE} #0 ${title}`,
      `${MONDAY} ${NOON} #2 Lunch`,
      `${WEDNESDAY} ${SIX_PM} #1 ${title}`,
      `${WEDNESDAY} ${NINE} #0 ${title}`,
      `${WEDNESDAY} ${NOON} #2 Lunch`,
    ]
    expect(shape(await rowsOf(id))).toEqual(renamed('Yoga'))
    expect(await storedSeries(id)).toEqual({
      slots: [{ slot: 1, startMinutes: SIX_PM, durationMin: LENGTH }, noon],
      dayVariants: [],
    })
    // The time follows the series from now on.
    expect(await save(id, { title: 'Mobility' })).toEqual({})
    expect(shape(await rowsOf(id))).toEqual(renamed('Mobility'))
  })

  it('"All in series" from a day’s own title of a time leaves the time’s title on its other days', async () => {
    const { id, edited } = await seedTwo()
    await updateSeriesDayFor(OWNER, { eventId: edited.id, title: 'Late' })

    await updateSeriesOccurrencesFor(OWNER, {
      ...movedBy(edited, HOUR),
      fields: { title: 'Yoga' },
    })

    const expected = [
      `${MONDAY} ${SIX_PM + HOUR} #1 Yoga`,
      `${MONDAY} ${NINE + HOUR} #0 Yoga`,
      `${WEDNESDAY} ${SIX_PM + HOUR} #1 Evening`,
      `${WEDNESDAY} ${NINE + HOUR} #0 Yoga`,
    ]
    expect(shape(await rowsOf(id))).toEqual(expected)
    expect(await storedSeries(id)).toEqual({
      slots: [{ slot: 1, startMinutes: SIX_PM + HOUR, durationMin: LENGTH }],
      dayVariants: [{ weekday: WEDNESDAY, slot: 1, title: 'Evening' }],
    })
    // Generated again from the stored rule, every row reads the same.
    await db.delete(events).where(eq(events.seriesId, id))
    await db.update(eventSeries).set({ generatedThrough: null }).where(eq(eventSeries.id, id))
    await generateEvents(OWNER)
    expect(shape(await rowsOf(id))).toEqual(expected)
  })

  it('"Every <Weekday>" moves and names that weekday’s edited time alone', async () => {
    const { id, edited } = await seedTwo()

    const result = await updateSeriesDayFor(OWNER, { ...movedBy(edited, HOUR), title: 'Late' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    expect(shape(await rowsOf(id))).toEqual([
      `${MONDAY} ${SIX_PM + HOUR} #1 Late`,
      `${MONDAY} ${NINE} #0 Stretch`,
      `${WEDNESDAY} ${SIX_PM} #1 Evening`,
      `${WEDNESDAY} ${NINE} #0 Stretch`,
    ])
    expect(await storedSeries(id)).toMatchObject({
      dayVariants: [{ weekday: MONDAY, slot: 1, title: 'Late', startMinutes: SIX_PM + HOUR }],
    })
  })

  it('"Every <Weekday>" refuses the start the day’s other time has, writing nothing', async () => {
    const { id, edited } = await seedTwo()
    const before = shape(await rowsOf(id))

    const result = await updateSeriesDayFor(OWNER, movedBy(edited, NINE - SIX_PM))

    expect(result).toEqual({ error: SERIES_SLOT_CLASH_ERROR })
    expect(shape(await rowsOf(id))).toEqual(before)
  })
})

describe('an edit opened before the times changed elsewhere', () => {
  const noon = { slot: 2, startMinutes: NOON, durationMin: LENGTH }

  it('is refused when another session moved a time, and leaves the move', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    const movedEvening = { ...evening, startMinutes: SIX_PM + LENGTH }
    expect(await save(id, { slots: [movedEvening], expectedSlots: [evening] })).toEqual({})
    const rows = await rowsOf(id)

    const late = await save(id, {
      title: 'Renamed',
      slots: [{ ...evening, title: 'Night' }],
      expectedSlots: [evening],
    })

    expect(late).toEqual({ error: SERIES_TIMES_CHANGED })
    expect(await storedSeries(id)).toMatchObject({ slots: [movedEvening] })
    expect(await rowsOf(id)).toEqual(rows)
  })

  it('is refused when another tab added a time under the number it would take', async () => {
    const id = await seedSeries()
    await save(id, { slots: [evening] })
    expect(await save(id, { slots: [evening, noon], expectedSlots: [evening] })).toEqual({})
    const rows = await rowsOf(id)

    // This tab saw the evening alone, so its own new time is numbered 2 as well.
    const late = await save(id, {
      slots: [evening, { ...noon, startMinutes: NOON + LENGTH }],
      expectedSlots: [evening],
    })

    expect(late).toEqual({ error: SERIES_TIMES_CHANGED })
    expect(await storedSeries(id)).toMatchObject({ slots: [evening, noon] })
    expect(await rowsOf(id)).toEqual(rows)
  })

  it.each([
    ['moves a time', { startMinutes: SIX_PM - LENGTH }],
    ['renames a time', { title: 'Night' }],
  ])(
    'is refused when it %s and another session’s times land between its read and its write',
    async (_, change) => {
      const id = await seedSeries()
      await save(id, { slots: [evening] })
      let landed: Row[] = []
      const raced = justBefore('update "event_series"', async () => {
        expect(await save(id, { slots: [evening, noon] })).toEqual({})
        landed = await rowsOf(id)
      })

      const late = await save(id, {
        title: 'Renamed',
        slots: [{ ...evening, ...change }],
        expectedSlots: [evening],
      })

      expect(raced()).toBe(true)
      expect(late).toEqual({ error: SERIES_TIMES_CHANGED })
      expect(await storedSeries(id)).toMatchObject({ slots: [evening, noon] })
      expect(await rowsOf(id)).toEqual(landed)
    },
  )

  it('is saved when the times still are as it opened', async () => {
    const id = await seedSeries()
    const wednesdays = { ...evening, weekdays: [WEDNESDAY] }
    await save(id, { slots: [wednesdays] })
    // Postgres hands a jsonb object back with its keys in its own order.
    const { weekdays, title, durationMin, startMinutes, slot } = wednesdays
    const reordered = { weekdays, title, durationMin, startMinutes, slot }
    expect(await save(id, { slots: [], expectedSlots: [reordered] })).toEqual({})
    expect(await storedSeries(id)).toMatchObject({ slots: [] })
  })
})

describe('a session that moves onto a day a save rebuilds, two times a day', () => {
  const LATER = LENGTH
  const SLOT_OF = { morning: 0, evening: 1 } as const
  type Time = keyof typeof SLOT_OF
  const laterEvening = { ...evening, startMinutes: SIX_PM + LATER }

  /** The series at both times, shared with friends, with the Monday and Wednesday of one week. */
  async function seedShared(): Promise<{
    id: string
    on: (weekday: number, time: Time) => Row
  }> {
    const id = await seedSeries()
    const shared = { visibility: 'friends', upcomingSharing: 'share' }
    expect(await save(id, { slots: [evening], ...shared })).toEqual({})
    const rows = await rowsOf(id)
    const mondays = rows.filter((row) => row.startAt.getUTCDay() === MONDAY)
    const { startAt: week } = mondays.filter((row) => row.seriesSlot === 0)[1]!
    const on = (weekday: number, time: Time): Row => {
      const [found, ...more] = rows.filter(
        (row) =>
          row.seriesSlot === SLOT_OF[time] &&
          row.startAt.getUTCDay() === weekday &&
          Math.abs(row.startAt.getTime() - week.getTime()) < THREE_DAYS_MS,
      )
      expect(more).toEqual([])
      return found!
    }
    return { id, on }
  }
  const THREE_DAYS_MS = 3 * 24 * 60 * 60_000

  const hide = (row: Row) =>
    db.update(events).set({ visibility: 'private' }).where(eq(events.id, row.id))

  /** Saves `fields` while `from` lands on the place of `to` after the save has read the rows. */
  async function raced(id: string, fields: object, [from, to]: readonly [Row, Row]) {
    const ran = justBefore('update "event_series"', () =>
      db
        .update(events)
        .set({
          startAt: to.startAt,
          endAt: new Date(to.startAt.getTime() + LENGTH * 60_000),
        })
        .where(eq(events.id, from.id)),
    )
    const answer = await save(id, fields)
    expect(ran()).toBe(true)
    return answer
  }

  /** Each row on the day of `row`, as its slot, local minutes and level. */
  async function dayOf(id: string, row: Row): Promise<string[]> {
    const day = row.startAt.toISOString().slice(0, 10)
    const rows = await db
      .select({ startAt: events.startAt, slot: events.seriesSlot, level: events.visibility })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, id)))
      .orderBy(asc(events.startAt), asc(events.seriesSlot))
    return rows
      .filter(({ startAt }) => startAt!.toISOString().startsWith(day))
      .map(({ startAt, slot, level }) => {
        const at = zonedWallClock(ZONE, startAt!)
        return `${at.hour * 60 + at.minute} #${slot} ${level}`
      })
  }

  it('a private evening onto a rebuilt evening: writes nothing, and the next save keeps it', async () => {
    const { id, on } = await seedShared()
    const [monday, wednesday] = [on(MONDAY, 'evening'), on(WEDNESDAY, 'evening')]
    await db.delete(events).where(eq(events.id, monday.id))
    await hide(wednesday)

    expect(await raced(id, { slots: [laterEvening] }, [wednesday, monday])).toEqual({
      error: SERIES_TIMES_CHANGED,
    })

    expect(await storedSeries(id)).toMatchObject({ slots: [evening] })
    const morning = `${NINE} #0 friends`
    expect(await dayOf(id, monday)).toEqual([morning, `${SIX_PM} #1 private`])

    expect(await save(id, { slots: [laterEvening] })).toEqual({})
    expect(await dayOf(id, monday)).toEqual([morning, `${SIX_PM + LATER} #1 private`])
  })

  it('a private morning onto a day whose evening alone is rebuilt: writes nothing, and the next save keeps it', async () => {
    const { id, on } = await seedShared()
    const [monday, wednesday] = [on(MONDAY, 'morning'), on(WEDNESDAY, 'morning')]
    await db.delete(events).where(eq(events.id, monday.id))
    await hide(wednesday)

    expect(await raced(id, { slots: [laterEvening] }, [wednesday, monday])).toEqual({
      error: SERIES_TIMES_CHANGED,
    })

    expect(await storedSeries(id)).toMatchObject({ slots: [evening] })
    const morning = `${NINE} #0 private`
    expect(await dayOf(id, monday)).toEqual([morning, `${SIX_PM} #1 friends`])

    expect(await save(id, { slots: [laterEvening] })).toEqual({})
    expect(await dayOf(id, monday)).toEqual([morning, `${SIX_PM + LATER} #1 private`])
  })

  describe.each(['morning', 'evening'] as const)('both rebuilt, a private %s arriving', (time) => {
    const other: Time = time === 'morning' ? 'evening' : 'morning'
    const both = { startMinutes: NINE + LATER, slots: [laterEvening] }

    it.each([time, other])('goes through where the %s there is private too', async (hidden) => {
      const { id, on } = await seedShared()
      await hide(on(MONDAY, hidden))
      await hide(on(WEDNESDAY, time))

      expect(await raced(id, both, [on(WEDNESDAY, time), on(MONDAY, time)])).toEqual({})

      expect(await dayOf(id, on(MONDAY, time))).toEqual([
        `${NINE + LATER} #0 private`,
        `${SIX_PM + LATER} #1 private`,
      ])
    })

    it('writes nothing where neither there is private', async () => {
      const { id, on } = await seedShared()
      await hide(on(WEDNESDAY, time))
      const before = (await rowsOf(id)).map((row) => row.id).sort()

      expect(await raced(id, both, [on(WEDNESDAY, time), on(MONDAY, time)])).toEqual({
        error: SERIES_TIMES_CHANGED,
      })

      expect(await storedSeries(id)).toMatchObject({ slots: [evening] })
      expect((await rowsOf(id)).map((row) => row.id).sort()).toEqual(before)
    })
  })
})

describe('a session a person made private, when a save changes the series’ times', () => {
  const HOUR = 60
  afterEach(() => {
    vi.useRealTimers()
  })
  const plain = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH }
  /** Every session public but the first evening one, which is private. */
  async function seedPrivateEvening(): Promise<{ id: string; at: Date }> {
    const { id, edited } = await seedTwo()
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.id, id))
    await db.update(events).set({ visibility: 'public' }).where(eq(events.seriesId, id))
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, edited.id))
    return { id, at: edited.startAt }
  }
  const privateRows = async (id: string) =>
    db
      .select({ id: events.id, startAt: events.startAt, seriesSlot: events.seriesSlot })
      .from(events)
      .where(and(eq(events.seriesId, id), eq(events.visibility, 'private')))

  it('keeps it when its time is removed and added again at the same start', async () => {
    const { id, at } = await seedPrivateEvening()
    expect(await save(id, { slots: [{ ...plain, slot: 2 }] })).toEqual({})
    expect(await privateRows(id)).toMatchObject([{ startAt: at, seriesSlot: 2 }])
  })

  it('keeps it when its time is removed and the series’ own moves onto its start', async () => {
    const { id, at } = await seedPrivateEvening()
    expect(await save(id, { slots: [], startMinutes: SIX_PM })).toEqual({})
    expect(await privateRows(id)).toMatchObject([{ startAt: at, seriesSlot: 0 }])
  })

  it('keeps it on the same row when its reminder has opened', async () => {
    const { id, at } = await seedPrivateEvening()
    const lead = 60
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(+at - 30 * 60_000) })
    await db.update(eventSeries).set({ remindMinutesBefore: lead }).where(eq(eventSeries.id, id))
    await db.update(events).set({ remindMinutesBefore: lead }).where(eq(events.seriesId, id))
    const [before] = await privateRows(id)
    expect(await save(id, { slots: [{ ...plain, slot: 2 }] })).toEqual({})
    expect(await privateRows(id)).toEqual([{ id: before!.id, startAt: at, seriesSlot: 2 }])
  })

  it('gives it to the other time of that day, and stays as it is itself', async () => {
    const { id, at } = await seedPrivateEvening()
    const [evening] = await privateRows(id)
    expect(await save(id, { startMinutes: NOON })).toEqual({})
    const noon = new Date(+at - (SIX_PM - NOON) * 60_000)
    expect((await privateRows(id)).sort((a, b) => +a.startAt! - +b.startAt!)).toEqual([
      { id: expect.any(String), startAt: noon, seriesSlot: 0 },
      evening,
    ])
  })

  it('puts a time moved onto a hand-moved session of another beside it, both kept', async () => {
    const { id, edited } = await seedTwo()
    // The edited Monday is filled by id; the other Monday's session is planned.
    const mondays = (await rowsOf(id)).filter(
      (row) => row.seriesSlot === 0 && row.startAt.getUTCDay() === MONDAY,
    )
    const base = mondays[0]!
    const target = new Date(+mondays[1]!.startAt - HOUR * 60_000)
    const baseTarget = new Date(+base.startAt - HOUR * 60_000)
    const lead = Math.ceil((+target - Date.now()) / 60_000) + 60
    await db.update(eventSeries).set({ remindMinutesBefore: lead }).where(eq(eventSeries.id, id))
    await db.update(events).set({ remindMinutesBefore: lead }).where(eq(events.seriesId, id))
    await db
      .update(events)
      .set({ startAt: target, endAt: new Date(+target + LENGTH * 60_000) })
      .where(eq(events.id, edited.id))

    expect(
      await updateSeriesDayFor(OWNER, {
        eventId: base.id,
        startAt: baseTarget.toISOString(),
        endAt: new Date(+baseTarget + LENGTH * 60_000).toISOString(),
      }),
    ).toHaveProperty('data')

    const there = (await rowsOf(id)).filter((row) => +row.startAt === +target)
    expect(there.map((row) => row.seriesSlot).sort()).toEqual([0, 1])
  })
})
