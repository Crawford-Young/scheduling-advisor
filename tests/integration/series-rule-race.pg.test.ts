import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The three series writers against a rule write that lands between their read
// and their own write (#851, docs/agents/series-and-habits.md). Each reads the
// series' rule, works out its writes from it and writes the rule back, so an
// unguarded write drops the other one. Here the other write is the app's own,
// committed just before the writer's batch leaves (`justBefore`), and the rows
// are read back: the writer refuses with its own failure and writes nothing.
// A save that changes no rule (#922) never writes the rule back: it lands
// beside the other write, or refuses when it writes variants or fills rows
// worked out from the rule it read. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import { SERIES_EDIT_FAILED } from '@/lib/schemas/event-bulk'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '85100000-0000-4000-8000-000000000851'
const MONDAY = 1
const WEDNESDAY = 3
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const MOVED_HOUR = 7
const OTHER_HOUR = 8
const DURATION_MIN = 30
const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR
/** How far ahead an ending series' `until` lies: past its first weeks' occurrences. */
const UNTIL_DAYS_AHEAD = 60
/** A reminder lead time the series did not have. */
const REMIND_LEAD = 10
/** Every series writer's first write: the series row, at the head of its batch. */
const SERIES_ROW_UPDATE = 'update "event_series"'
/** An "Every <Weekday>" time change's failure (`rebuildSeriesWeekday`): its retry reads the rule again. */
const RULE_EDIT_FAILED = "Couldn't update this series' upcoming events. Save again to retry."

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-851@example.test', name: 'Owner', username: 'pg_851' })
})

afterEach(async () => {
  restoreFetch()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/**
 * A 06:00 UTC series through the app's own create, its occurrences generated
 * with it; daily unless `weekdays` are given, and ending on `until` when given.
 */
async function seedSeries(weekdays?: number[], until?: Date): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Gym',
    ...(weekdays === undefined ? { freq: 'daily' } : { freq: 'weekly', weekdays }),
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    ...(until === undefined ? {} : { until }),
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

interface Upcoming {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date
}

/** The series' upcoming occurrences, in start order, on `weekday` when given. */
async function upcomingOf(seriesId: string, weekday?: number): Promise<Upcoming[]> {
  const rows = (await db
    .select({ id: events.id, title: events.title, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
    .orderBy(asc(events.startAt))) as Upcoming[]
  return weekday === undefined ? rows : rows.filter((row) => row.startAt.getUTCDay() === weekday)
}

async function seriesOf(seriesId: string): Promise<(typeof eventSeries)['$inferSelect']> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return row!
}

/** The other write: lands, committed, just before the writer's batch is sent. */
function landsFirst(write: () => Promise<object>): () => boolean {
  return justBefore(SERIES_ROW_UPDATE, async () => {
    const result = await write()
    if (!('data' in result)) throw new Error('the other write was refused')
  })
}

describe('"All in series" (`updateSeriesOccurrencesFor`) against a rule edit', () => {
  async function moveAnHourLater(seriesId: string, options = {}): Promise<unknown> {
    const [next] = await upcomingOf(seriesId)
    return updateSeriesOccurrencesFor(
      OWNER,
      {
        eventId: next!.id,
        startAt: new Date(next!.startAt.getTime() + MS_PER_HOUR).toISOString(),
        endAt: new Date(next!.endAt.getTime() + MS_PER_HOUR).toISOString(),
      },
      options,
    )
  }

  it('refuses a move whose rule changed since its read, and leaves the edit’s rule and rows', async () => {
    const id = await seedSeries()
    const edit = landsFirst(() =>
      updateSeriesFor(OWNER, { id, startMinutes: OTHER_HOUR * MINUTES_PER_HOUR }),
    )

    const result = await moveAnHourLater(id)

    expect(edit()).toBe(true)
    expect((await seriesOf(id)).startMinutes).toBe(OTHER_HOUR * MINUTES_PER_HOUR)
    const hours = (await upcomingOf(id)).map((row) => row.startAt.getUTCHours())
    expect(hours.length).toBeGreaterThan(0)
    expect(new Set(hours)).toEqual(new Set([OTHER_HOUR]))
    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
  })

  it('refuses the same race under the MCP condition with the same failure, not a fixed one', async () => {
    const id = await seedSeries()
    const edit = landsFirst(() =>
      updateSeriesFor(OWNER, { id, startMinutes: OTHER_HOUR * MINUTES_PER_HOUR }),
    )

    const result = await moveAnHourLater(id, { unlessFixed: true })

    expect(edit()).toBe(true)
    expect((await seriesOf(id)).startMinutes).toBe(OTHER_HOUR * MINUTES_PER_HOUR)
    expect(new Set((await upcomingOf(id)).map((row) => row.startAt.getUTCHours()))).toEqual(
      new Set([OTHER_HOUR]),
    )
    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
  })

  // A rule column cleared since the read (#921): the read's value no longer
  // equals NULL, so the comparison is unknown, not false, and must still refuse.
  it.each([
    ['plain', {}],
    ['MCP', { unlessFixed: true }],
  ])(
    'refuses a %s move whose end date was cleared since its read, and moves no row',
    async (_mode, options) => {
      const id = await seedSeries(undefined, new Date(Date.now() + UNTIL_DAYS_AHEAD * MS_PER_DAY))
      const edit = landsFirst(() => updateSeriesFor(OWNER, { id, until: null }))

      const result = await moveAnHourLater(id, options)

      expect(edit()).toBe(true)
      const stored = await seriesOf(id)
      expect(stored.until).toBeNull()
      expect(stored.startMinutes).toBe(START_HOUR * MINUTES_PER_HOUR)
      const hours = (await upcomingOf(id)).map((row) => row.startAt.getUTCHours())
      expect(hours.length).toBeGreaterThan(0)
      expect(new Set(hours)).toEqual(new Set([START_HOUR]))
      expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    },
  )

  it('moves the series when nothing changed its rule', async () => {
    const id = await seedSeries()

    const result = await moveAnHourLater(id)

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).startMinutes).toBe(MOVED_HOUR * MINUTES_PER_HOUR)
    expect(new Set((await upcomingOf(id)).map((row) => row.startAt.getUTCHours()))).toEqual(
      new Set([MOVED_HOUR]),
    )
  })
})

describe('"Every <Weekday>" (`updateSeriesDayFor`) against another weekday’s edit', () => {
  /** Wednesday's variant, written by its own "Every Wednesday" rename. */
  async function renameWednesdays(seriesId: string): Promise<object> {
    const [wednesday] = await upcomingOf(seriesId, WEDNESDAY)
    return updateSeriesDayFor(OWNER, { eventId: wednesday!.id, title: 'Arm day' })
  }

  it('refuses a rename whose variants changed since its read, and keeps the other weekday’s', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const [monday] = await upcomingOf(id, MONDAY)
    const other = landsFirst(() => renameWednesdays(id))

    const result = await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Leg day' })

    expect(other()).toBe(true)
    expect((await seriesOf(id)).dayVariants).toEqual([{ weekday: WEDNESDAY, title: 'Arm day' }])
    expect(new Set((await upcomingOf(id, MONDAY)).map((row) => row.title))).toEqual(
      new Set(['Gym']),
    )
    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
  })

  it('refuses a time change whose variants changed since its read, and rebuilds nothing', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const [monday] = await upcomingOf(id, MONDAY)
    const other = landsFirst(() => renameWednesdays(id))

    const result = await updateSeriesDayFor(OWNER, {
      eventId: monday!.id,
      startAt: new Date(monday!.startAt.getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(monday!.endAt.getTime() + MS_PER_HOUR).toISOString(),
    })

    expect(other()).toBe(true)
    expect((await seriesOf(id)).dayVariants).toEqual([{ weekday: WEDNESDAY, title: 'Arm day' }])
    const mondays = await upcomingOf(id, MONDAY)
    expect(mondays.map((row) => row.id)).toContain(monday!.id)
    expect(new Set(mondays.map((row) => row.startAt.getUTCHours()))).toEqual(new Set([START_HOUR]))
    expect(result).toEqual({ error: RULE_EDIT_FAILED })
  })

  it('writes the variant when nothing changed the series', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const [monday] = await upcomingOf(id, MONDAY)

    const result = await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Leg day' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    expect((await seriesOf(id)).dayVariants).toEqual([{ weekday: MONDAY, title: 'Leg day' }])
  })
})

describe('a rule edit (`editRule`, through `updateSeriesFor`) against a weekday’s edit', () => {
  // A retry from the same open dialog would send its weekdays over these ones,
  // so the refusal asks for a reopen, never for another save (cybond-specs#58).
  it('refuses a weekdays edit whose weekdays changed since its read, and says to reopen', async () => {
    const id = await seedSeries([MONDAY])
    const other = landsFirst(() => updateSeriesFor(OWNER, { id, weekdays: [WEDNESDAY] }))

    const result = await updateSeriesFor(OWNER, { id, weekdays: [MONDAY, WEDNESDAY] })

    expect(other()).toBe(true)
    expect(result).toEqual({ error: SERIES_CHANGED })
    expect((await seriesOf(id)).weekdays).toEqual([WEDNESDAY])
    expect(await upcomingOf(id, MONDAY)).toEqual([])
    expect((await upcomingOf(id, WEDNESDAY)).length).toBeGreaterThan(0)
  })

  it('refuses a rule edit whose variants changed since its read, and rebuilds nothing', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const before = (await upcomingOf(id)).map((row) => row.id)
    const other = landsFirst(async () => {
      const [wednesday] = await upcomingOf(id, WEDNESDAY)
      return updateSeriesDayFor(OWNER, { eventId: wednesday!.id, title: 'Arm day' })
    })

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: MOVED_HOUR * MINUTES_PER_HOUR,
    })

    expect(other()).toBe(true)
    const stored = await seriesOf(id)
    expect(stored.dayVariants).toEqual([{ weekday: WEDNESDAY, title: 'Arm day' }])
    expect(stored.startMinutes).toBe(START_HOUR * MINUTES_PER_HOUR)
    expect((await upcomingOf(id)).map((row) => row.id)).toEqual(before)
    expect(result).toEqual({ error: SERIES_CHANGED })
  })

  it('applies a rule edit when a sweep’s mark-only claim landed first: the mark is no rule', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const sweep = justBefore(SERIES_ROW_UPDATE, () =>
      db
        .update(eventSeries)
        .set({ generatedThrough: new Date(Date.now() + 2 * MS_PER_HOUR) })
        .where(eq(eventSeries.id, id)),
    )

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: MOVED_HOUR * MINUTES_PER_HOUR,
    })

    expect(sweep()).toBe(true)
    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).startMinutes).toBe(MOVED_HOUR * MINUTES_PER_HOUR)
    expect(new Set((await upcomingOf(id)).map((row) => row.startAt.getUTCHours()))).toEqual(
      new Set([MOVED_HOUR]),
    )
  })
})

describe('a save that changes no rule (`updateSeriesFor`) against a rule write (#922)', () => {
  /** "All in series": the next occurrence an hour later, and the series with it. */
  async function moveAll(seriesId: string): Promise<object> {
    const [next] = await upcomingOf(seriesId)
    return updateSeriesOccurrencesFor(OWNER, {
      eventId: next!.id,
      startAt: new Date(next!.startAt.getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(next!.endAt.getTime() + MS_PER_HOUR).toISOString(),
    })
  }

  /** "Every Wednesday": the next Wednesday an hour later, and Wednesday's variant with it. */
  async function moveWednesdays(seriesId: string): Promise<object> {
    const [wednesday] = await upcomingOf(seriesId, WEDNESDAY)
    return updateSeriesDayFor(OWNER, {
      eventId: wednesday!.id,
      startAt: new Date(wednesday!.startAt.getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(wednesday!.endAt.getTime() + MS_PER_HOUR).toISOString(),
    })
  }

  /** A variant change that fills no row and rebuilds nothing: Monday's own details. */
  const MONDAY_DETAILS = [
    { weekday: MONDAY, details: [{ id: 'n1', kind: 'note', text: 'Bring chalk', shared: false }] },
  ]

  // Each save writes the series row alone or with a carry of its own, nothing
  // worked out from the rule: fixed, the reminder and tracked carry, the colour
  // is a plain write.
  const landing = [
    ['fixed', { fixed: true }],
    ['reminder', { remindMinutesBefore: REMIND_LEAD }],
    ['tracked', { tracked: false }],
    ['colour', { color: '#2563eb' }],
  ] as const

  it.each(landing)(
    'a %s save lands beside an "All in series" move, and the move’s rule and rows stand',
    async (_save, change) => {
      const id = await seedSeries()
      const other = landsFirst(() => moveAll(id))

      const result = await updateSeriesFor(OWNER, { id, ...change })

      expect(other()).toBe(true)
      expect(result).toHaveProperty('data')
      const stored = await seriesOf(id)
      expect(stored).toMatchObject(change)
      expect(stored.startMinutes).toBe(MOVED_HOUR * MINUTES_PER_HOUR)
      const hours = (await upcomingOf(id)).map((row) => row.startAt.getUTCHours())
      expect(hours.length).toBeGreaterThan(0)
      expect(new Set(hours)).toEqual(new Set([MOVED_HOUR]))
    },
  )

  it.each(landing)(
    'a %s save lands beside an "Every Wednesday" move, and the weekday’s variant stands',
    async (_save, change) => {
      const id = await seedSeries([MONDAY, WEDNESDAY])
      const other = landsFirst(() => moveWednesdays(id))

      const result = await updateSeriesFor(OWNER, { id, ...change })

      expect(other()).toBe(true)
      expect(result).toHaveProperty('data')
      const stored = await seriesOf(id)
      expect(stored).toMatchObject(change)
      expect(stored.startMinutes).toBe(START_HOUR * MINUTES_PER_HOUR)
      expect(stored.dayVariants).toEqual([
        expect.objectContaining({
          weekday: WEDNESDAY,
          startMinutes: MOVED_HOUR * MINUTES_PER_HOUR,
        }),
      ])
      const wednesdays = (await upcomingOf(id, WEDNESDAY)).map((row) => row.startAt.getUTCHours())
      expect(wednesdays.length).toBeGreaterThan(0)
      expect(new Set(wednesdays)).toEqual(new Set([MOVED_HOUR]))
    },
  )

  it('refuses a title save whose rule moved since its read, and leaves the move’s rule and rows', async () => {
    const id = await seedSeries()
    const other = landsFirst(() => moveAll(id))

    const result = await updateSeriesFor(OWNER, { id, title: 'Renamed' })

    expect(other()).toBe(true)
    expect(result).toEqual({ error: SERIES_CHANGED })
    const stored = await seriesOf(id)
    expect(stored.title).toBe('Gym')
    expect(stored.startMinutes).toBe(MOVED_HOUR * MINUTES_PER_HOUR)
    const upcoming = await upcomingOf(id)
    expect(upcoming.length).toBeGreaterThan(0)
    expect(new Set(upcoming.map((row) => row.startAt.getUTCHours()))).toEqual(new Set([MOVED_HOUR]))
    expect(new Set(upcoming.map((row) => row.title))).toEqual(new Set(['Gym']))
  })

  it('refuses a title save whose variants changed since its read, and keeps the weekday’s title', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const other = landsFirst(async () => {
      const [wednesday] = await upcomingOf(id, WEDNESDAY)
      return updateSeriesDayFor(OWNER, { eventId: wednesday!.id, title: 'Arm day' })
    })

    const result = await updateSeriesFor(OWNER, { id, title: 'Renamed' })

    expect(other()).toBe(true)
    expect(result).toEqual({ error: SERIES_CHANGED })
    const stored = await seriesOf(id)
    expect(stored.title).toBe('Gym')
    expect(stored.dayVariants).toEqual([{ weekday: WEDNESDAY, title: 'Arm day' }])
    expect(new Set((await upcomingOf(id, WEDNESDAY)).map((row) => row.title))).toEqual(
      new Set(['Arm day']),
    )
    expect(new Set((await upcomingOf(id, MONDAY)).map((row) => row.title))).toEqual(
      new Set(['Gym']),
    )
  })

  it('refuses a variant save whose rule moved since its read, and leaves the move’s rule', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const other = landsFirst(() => moveAll(id))

    const result = await updateSeriesFor(OWNER, { id, dayVariants: MONDAY_DETAILS })

    expect(other()).toBe(true)
    expect(result).toEqual({ error: SERIES_CHANGED })
    const stored = await seriesOf(id)
    expect(stored.startMinutes).toBe(MOVED_HOUR * MINUTES_PER_HOUR)
    expect(stored.dayVariants).toEqual([])
  })

  it('writes the title and fills the rows when nothing changed the rule', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])

    const result = await updateSeriesFor(OWNER, { id, title: 'Renamed' })

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).title).toBe('Renamed')
    expect(new Set((await upcomingOf(id)).map((row) => row.title))).toEqual(new Set(['Renamed']))
  })

  it('writes the variant when nothing changed the rule', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])

    const result = await updateSeriesFor(OWNER, { id, dayVariants: MONDAY_DETAILS })

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).dayVariants).toEqual(MONDAY_DETAILS)
  })
})

// #898: a save writes only the columns it changes, so another edit of the
// series' own fields since the read stands. A save that rebuilds rows, or fills
// them, works them out from those fields, so it refuses when they changed.
describe('a series save (`updateSeriesFor`) against another edit of the series’ own fields (#898)', () => {
  const RENAMED = { title: 'Renamed', description: 'Bring chalk' }

  it.each([
    ['fixed', { fixed: true }],
    ['reminder', { remindMinutesBefore: REMIND_LEAD }],
    ['tracked', { tracked: false }],
    ['colour', { color: '#2563eb' }],
  ])('a %s save keeps a title and description written since its read', async (_save, change) => {
    const id = await seedSeries()
    const other = landsFirst(() => updateSeriesFor(OWNER, { id, ...RENAMED }))

    const result = await updateSeriesFor(OWNER, { id, ...change })

    expect(other()).toBe(true)
    expect(result).toHaveProperty('data')
    expect(await seriesOf(id)).toMatchObject({ ...RENAMED, ...change })
    expect(new Set((await upcomingOf(id)).map((row) => row.title))).toEqual(new Set(['Renamed']))
  })

  // The Events dialog sends its description, location and colour with every save.
  it('keeps a description written since its read when the save sends the one it read', async () => {
    const id = await seedSeries()
    const other = landsFirst(() => updateSeriesFor(OWNER, { id, ...RENAMED }))

    const result = await updateSeriesFor(OWNER, { id, description: null, color: '#2563eb' })

    expect(other()).toBe(true)
    expect(result).toHaveProperty('data')
    expect(await seriesOf(id)).toMatchObject({ ...RENAMED, color: '#2563eb' })
  })

  it.each([
    ['renamed', RENAMED],
    ['fixed', { fixed: true }],
    ['recoloured', { color: '#2563eb' }],
    ['given details', { details: [{ id: 'n1', kind: 'note', text: 'Chalk', shared: false }] }],
  ])(
    'refuses a rule edit of a series %s since its read, and rebuilds nothing',
    async (_n, edit) => {
      const id = await seedSeries()
      const before = (await upcomingOf(id)).map((row) => row.id)
      const other = landsFirst(() => updateSeriesFor(OWNER, { id, ...edit }))

      const result = await updateSeriesFor(OWNER, {
        id,
        startMinutes: MOVED_HOUR * MINUTES_PER_HOUR,
      })

      expect(other()).toBe(true)
      expect(result).toEqual({ error: RULE_EDIT_FAILED })
      expect(await seriesOf(id)).toMatchObject({
        ...edit,
        startMinutes: START_HOUR * MINUTES_PER_HOUR,
      })
      expect((await upcomingOf(id)).map((row) => row.id)).toEqual(before)
    },
  )

  it('refuses to clear a weekday’s own title after a rename, so no row takes the old one', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const [monday] = await upcomingOf(id, MONDAY)
    await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Leg day' })
    const other = landsFirst(() => updateSeriesFor(OWNER, { id, ...RENAMED }))

    const result = await updateSeriesFor(OWNER, { id, dayVariants: [{ weekday: MONDAY }] })

    expect(other()).toBe(true)
    expect(result).toEqual({ error: RULE_EDIT_FAILED })
    expect(await seriesOf(id)).toMatchObject({
      title: 'Renamed',
      dayVariants: [{ weekday: MONDAY, title: 'Leg day' }],
    })
    expect(new Set((await upcomingOf(id, MONDAY)).map((row) => row.title))).toEqual(
      new Set(['Leg day']),
    )
  })
})

// #930: the Events row's edit dialog sends only the parts of the rule the
// person changed (here the Repeat end), so a dialog opened before another rule
// write merges its part over that write's rule rather than putting its own back.
describe('a save that changes the Repeat end alone (`updateSeriesFor`) after a rule write (#930)', () => {
  /** Another rule write since the dialog opened: Wednesdays at 08:00. */
  const NEWER_RULE = { weekdays: [WEDNESDAY], startMinutes: OTHER_HOUR * MINUTES_PER_HOUR }

  function untilAhead(): Date {
    return new Date(Date.now() + UNTIL_DAYS_AHEAD * MS_PER_DAY)
  }

  async function expectNewerRuleEnding(seriesId: string, until: Date): Promise<void> {
    const stored = await seriesOf(seriesId)
    expect(stored).toMatchObject({ ...NEWER_RULE, durationMin: DURATION_MIN })
    expect(stored.until?.getTime()).toBe(until.getTime())
    const upcoming = await upcomingOf(seriesId)
    expect(upcoming.length).toBeGreaterThan(0)
    expect(new Set(upcoming.map((row) => row.startAt.getUTCDay()))).toEqual(new Set([WEDNESDAY]))
    expect(new Set(upcoming.map((row) => row.startAt.getUTCHours()))).toEqual(new Set([OTHER_HOUR]))
    expect(upcoming.every((row) => row.startAt <= until)).toBe(true)
  }

  it('keeps the weekdays and time written since, and sets the end', async () => {
    const id = await seedSeries([MONDAY])
    expect(await updateSeriesFor(OWNER, { id, ...NEWER_RULE })).toHaveProperty('data')
    const until = untilAhead()

    const result = await updateSeriesFor(OWNER, { id, until })

    expect(result).toHaveProperty('data')
    await expectNewerRuleEnding(id, until)
  })

  it('refuses when the rule write lands between its read and write, and its retry merges', async () => {
    const id = await seedSeries([MONDAY])
    const other = landsFirst(() => updateSeriesFor(OWNER, { id, ...NEWER_RULE }))
    const until = untilAhead()

    const refused = await updateSeriesFor(OWNER, { id, until })

    expect(other()).toBe(true)
    expect(refused).toEqual({ error: SERIES_CHANGED })
    expect((await seriesOf(id)).until).toBeNull()
    expect(await updateSeriesFor(OWNER, { id, until })).toHaveProperty('data')
    await expectNewerRuleEnding(id, until)
  })
})

// #932: the Events row's edit dialog sends only the weekdays whose Per day
// variant the person changed (a removal as the bare weekday), and
// `updateSeriesFor` merges them over the variants as stored, so a dialog
// opened before another weekday's "Every <Weekday>" edit keeps that edit.
describe('a Per day save (`updateSeriesFor`) after another weekday’s variant changed (#932)', () => {
  /** Both weekdays named as the dialog saw them; then Wednesday renamed elsewhere. */
  async function seedStaleDialog(): Promise<string> {
    const id = await seedSeries([MONDAY, WEDNESDAY])
    const [monday] = await upcomingOf(id, MONDAY)
    const [wednesday] = await upcomingOf(id, WEDNESDAY)
    await updateSeriesDayFor(OWNER, { eventId: monday!.id, title: 'Leg day' })
    await updateSeriesDayFor(OWNER, { eventId: wednesday!.id, title: 'Arm day' })
    // The dialog is open here; then "Every Wednesday" renames them again.
    expect(
      await updateSeriesDayFor(OWNER, { eventId: wednesday!.id, title: 'Core day' }),
    ).toHaveProperty('data')
    return id
  }

  async function titlesOn(seriesId: string, weekday: number): Promise<Set<string>> {
    return new Set((await upcomingOf(seriesId, weekday)).map((row) => row.title))
  }

  it('renames Mondays and keeps Wednesday’s newer variant and rows', async () => {
    const id = await seedStaleDialog()

    const result = await updateSeriesFor(OWNER, {
      id,
      dayVariants: [{ weekday: MONDAY, title: 'Hill day' }],
    })

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).dayVariants).toEqual([
      { weekday: MONDAY, title: 'Hill day' },
      { weekday: WEDNESDAY, title: 'Core day' },
    ])
    expect(await titlesOn(id, MONDAY)).toEqual(new Set(['Hill day']))
    expect(await titlesOn(id, WEDNESDAY)).toEqual(new Set(['Core day']))
  })

  it('a Monday cleared in the dialog goes back to the series title; Wednesday’s stays', async () => {
    const id = await seedStaleDialog()

    const result = await updateSeriesFor(OWNER, { id, dayVariants: [{ weekday: MONDAY }] })

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).dayVariants).toEqual([{ weekday: WEDNESDAY, title: 'Core day' }])
    expect(await titlesOn(id, MONDAY)).toEqual(new Set(['Gym']))
    expect(await titlesOn(id, WEDNESDAY)).toEqual(new Set(['Core day']))
  })

  it('a fresh dialog saves every weekday it changed', async () => {
    const id = await seedSeries([MONDAY, WEDNESDAY])

    const result = await updateSeriesFor(OWNER, {
      id,
      dayVariants: [
        { weekday: MONDAY, title: 'Hill day' },
        { weekday: WEDNESDAY, title: 'Core day' },
      ],
    })

    expect(result).toHaveProperty('data')
    expect((await seriesOf(id)).dayVariants).toEqual([
      { weekday: MONDAY, title: 'Hill day' },
      { weekday: WEDNESDAY, title: 'Core day' },
    ])
    expect(await titlesOn(id, MONDAY)).toEqual(new Set(['Hill day']))
    expect(await titlesOn(id, WEDNESDAY)).toEqual(new Set(['Core day']))
  })
})
