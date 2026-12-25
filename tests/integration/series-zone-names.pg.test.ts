import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Series whose stored zone Postgres may not know: a name it was built without,
// an offset, or no zone at all (docs/agents/series-and-habits.md, "Slots").
// Which day a session is on is worked out from the zone's offsets, so each way
// to save such a series still goes through. Against a real Postgres; only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  at,
  NEW_HOUR,
  NEW_START_MINUTES,
  note,
  OWNER,
  resetOwner,
  seedSeries,
  sessionOn,
  sessionsOf,
  START_HOUR,
} from './series-sharing-fixture'
import { restoreFetch } from './support/race'

beforeAll(resetOwner)
afterEach(restoreFetch)

const DAY = 3
const HALF_HOUR_MS = 30 * 60_000
const NO_ZONE = 'Bogus/Zone'
/** `Asia/Kolkata` is one every Postgres knows. The offset is never New York's, where the sessions stand. */
const ZONES = ['Asia/Kolkata', 'Asia/Calcutta', 'AET', '-0700', NO_ZONE]

type Save = (seriesId: string, eventId: string) => Promise<unknown>
interface Way {
  readonly save: Save
  /** The save itself reads days or times in Postgres, in the series' zone. */
  readonly readsZone?: boolean
}

const time = {
  startAt: at(DAY, NEW_HOUR).toISOString(),
  endAt: at(DAY, NEW_HOUR + 1).toISOString(),
}
const series =
  (fields: object): Save =>
  (id) =>
    updateSeriesFor(OWNER, { id, ...fields })
const all =
  (fields: object): Save =>
  (_, eventId) =>
    updateSeriesOccurrencesFor(OWNER, { eventId, ...fields })
const day =
  (fields: object): Save =>
  (_, eventId) =>
    updateSeriesDayFor(OWNER, { eventId, ...fields })

const WAYS: Readonly<Record<string, Way>> = {
  'the series, its title': { save: series({ title: 'New' }) },
  'the series, a stricter level': { save: series({ visibility: 'private' }) },
  'the series, a looser level': { save: series({ visibility: 'public' }) },
  'the series, its location': { save: series({ location: 'Hall' }) },
  'the series, its description': { save: series({ description: 'Hall' }) },
  'the series, its color': { save: series({ color: 'blue' }) },
  'the series, Fixed': { save: series({ fixed: true }) },
  'the series, its reminder': { save: series({ remindMinutesBefore: 30 }) },
  'the series, tracked': { save: series({ tracked: true }) },
  'the series, its blocks': { save: series({ details: [note('n1', false), note('n2', true)] }) },
  'the series, its time': { save: series({ startMinutes: NEW_START_MINUTES }) },
  'all in series, the title': { save: all({ fields: { title: 'New' } }) },
  'all in series, the level': { save: all({ fields: { visibility: 'private' } }) },
  'all in series, the location': { save: all({ fields: { location: 'Hall' } }) },
  'all in series, the color': { save: all({ fields: { color: 'blue' } }) },
  'all in series, the time': { save: all({ ...time, fields: {} }), readsZone: true },
  'one weekday, the title': { save: day({ title: 'New' }) },
  'one weekday, the description': { save: day({ description: 'New' }) },
  'one weekday, the time': { save: day(time) },
}

async function knownToPostgres(zone: string): Promise<boolean> {
  try {
    await db.execute(sql`select now() at time zone ${zone}`)
    return true
  } catch {
    return false
  }
}

/** Whether a save of a series in `zone` goes through, by what the save itself asks of the zone. */
async function goesThrough(zone: string, name: string): Promise<boolean> {
  if (WAYS[name]!.readsZone) return knownToPostgres(zone)
  // Planning the rule's own times, and naming the weekday a one-weekday save
  // is for, need a zone the app knows.
  const inNode = name === 'the series, its time' || name.startsWith('one weekday')
  return !inNode || zone !== NO_ZONE
}

/** 'saved', or what stopped the save. */
async function answer(run: () => Promise<unknown>): Promise<string> {
  try {
    const result = (await run()) as { error?: unknown }
    return result.error === undefined ? 'saved' : JSON.stringify(result.error)
  } catch (err) {
    return `threw ${(err as Error).name}`
  }
}

/** A second session half an hour after each one still to come, for a time the series has no more. */
async function secondSessions(seriesId: string): Promise<void> {
  const rows = (await sessionsOf(seriesId)).filter(({ status, startAt }) => {
    return status === 'pending' && startAt! >= at(DAY, START_HOUR)
  })
  await db.insert(events).values(
    rows.map((row) => ({
      ...row,
      id: undefined,
      startAt: new Date(+row.startAt! + HALF_HOUR_MS),
      endAt: new Date(+row.endAt! + HALF_HOUR_MS),
      seriesSlot: 1,
    })),
  )
}

describe.each(ZONES)('a series in %s', (zone) => {
  it.each(Object.keys(WAYS))('with one session a day saves as it always has: %s', async (name) => {
    const seriesId = await seedSeries()
    const { id } = await sessionOn(seriesId, DAY)
    await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, seriesId))

    const said = await answer(() => WAYS[name]!.save(seriesId, id))

    expect(said === 'saved', said).toBe(await goesThrough(zone, name))
  })

  it.each(Object.keys(WAYS))('with two sessions a day saves too: %s', async (name) => {
    const seriesId = await seedSeries()
    const { id } = await sessionOn(seriesId, DAY)
    await secondSessions(seriesId)
    await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, seriesId))

    const said = await answer(() => WAYS[name]!.save(seriesId, id))

    expect(said === 'saved', said).toBe(await goesThrough(zone, name))
  })

  it.each(['the series, its title', 'all in series, the title'])(
    'holds a new title to the sharing it had that day: %s',
    async (name) => {
      const seriesId = await seedSeries()
      const { id } = await sessionOn(seriesId, DAY)
      await secondSessions(seriesId)
      const start = at(DAY, START_HOUR)
      const beside = new Date(+start + HALF_HOUR_MS)
      await db
        .update(events)
        .set({ title: 'New', visibility: 'private', fixed: true })
        .where(eq(events.startAt, beside))
      await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, seriesId))

      expect(await answer(() => WAYS[name]!.save(seriesId, id))).toBe('saved')

      const levels = new Map(
        (await sessionsOf(seriesId)).map((row) => [
          +row.startAt!,
          `${row.title} ${row.visibility}`,
        ]),
      )
      expect(levels.get(+start)).toBe('New private')
      expect(levels.get(+beside)).toBe('New private')
      expect(levels.get(+at(DAY + 1, START_HOUR))).toBe('New friends')
    },
  )
})

const MONDAY = 1
const TUESDAY = 2
/** Before New York's clocks go forward on 2027-03-14, with sessions generated past it. */
const BEFORE_THE_CHANGE = new Date('2027-03-01T12:00:00.000Z')
const AFTER_THE_CHANGE = new Date('2027-03-14T12:00:00.000Z')

// Each time is on another day in UTC, so a day read there would be the wrong one.
describe.each([
  { zone: 'America/New_York', startMinutes: 23 * 60 + 30 },
  { zone: 'Asia/Calcutta', startMinutes: 15 },
])('the sessions of one weekday in $zone', ({ zone, startMinutes }) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: BEFORE_THE_CHANGE })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const weekdayIn = (instant: Date): string =>
    new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' }).format(instant)

  async function seeded(): Promise<{
    seriesId: string
    mondays: Awaited<ReturnType<typeof sessionsOf>>
  }> {
    const created = await createSeriesFor(OWNER, {
      title: 'Late walk',
      freq: 'weekly',
      weekdays: [MONDAY, TUESDAY],
      startMinutes,
      durationMin: 15,
      timeZone: zone,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const seriesId = created.data.id
    // A create stores a zone's current name, so an older one is set on the row.
    await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, seriesId))
    const mondays = (await sessionsOf(seriesId)).filter((row) => weekdayIn(row.startAt!) === 'Mon')
    expect(mondays.some((row) => row.startAt! < AFTER_THE_CHANGE)).toBe(true)
    expect(mondays.some((row) => row.startAt! > AFTER_THE_CHANGE)).toBe(true)
    return { seriesId, mondays }
  }

  it('takes "Every Monday" title, and no other weekday does', async () => {
    const { seriesId, mondays } = await seeded()

    expect(await updateSeriesDayFor(OWNER, { eventId: mondays[0]!.id, title: 'New' })).toEqual({
      data: { weekday: MONDAY },
    })

    for (const row of await sessionsOf(seriesId)) {
      expect(row.title).toBe(weekdayIn(row.startAt!) === 'Mon' ? 'New' : 'Late walk')
    }
  })

  it('is rebuilt alone by a new time for Mondays', async () => {
    const { seriesId, mondays } = await seeded()
    const before = await sessionsOf(seriesId)
    const first = mondays[0]!
    const shiftMs = -HALF_HOUR_MS / 6

    expect(
      await updateSeriesDayFor(OWNER, {
        eventId: first.id,
        startAt: new Date(+first.startAt! + shiftMs).toISOString(),
        endAt: new Date(+first.endAt! + shiftMs).toISOString(),
      }),
    ).toEqual({ data: { weekday: MONDAY } })

    const after = await sessionsOf(seriesId)
    const tuesdays = (rows: typeof after) => rows.filter((row) => weekdayIn(row.startAt!) === 'Tue')
    expect(tuesdays(after)).toEqual(tuesdays(before))
    const moved = after.filter((row) => weekdayIn(row.startAt!) === 'Mon')
    expect(moved).toHaveLength(mondays.length)
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeStyle: 'short' })
    expect(new Set(moved.map((row) => clock.format(row.startAt!)))).toEqual(
      new Set([clock.format(new Date(+first.startAt! + shiftMs))]),
    )
  })
})
