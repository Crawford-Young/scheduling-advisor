import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Which local day a session is on when a save gives it a new title, so it
// takes the sharing the title had that day (docs/agents/series-and-habits.md,
// "Slots"): on the days a zone changes its offset, and when a session moves
// while the save is on its way. Against a real Postgres; only `next/cache` and
// `server-only` are mocked, and the clock stands still.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import { SERIES_EDIT_FAILED } from '@/lib/schemas/event-bulk'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '58200000-0000-4000-8000-000000000058'
const HOUR = 60
const LENGTH = 15
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const FAR_DAYS = 400

beforeAll(resetDatabase)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await db.delete(users)
  await db.insert(users).values({ id: OWNER, email: 'pg-582@example.test', name: 'Owner' })
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
})

/** `minutes` after midnight of `day` (YYYY-MM-DD), `plus` days on, in `zone`. */
function at(zone: string, day: string, plus: number, minutes: number): Date {
  const [year, month, date] = day.split('-').map(Number)
  const hour = Math.floor(minutes / HOUR)
  return wallClockToUtc(zone, year!, month! - 1, date! + plus, hour, minutes % HOUR, 0, 0)
}

async function daily(zone: string, startMinutes: number): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Stretch',
    freq: 'daily',
    startMinutes,
    durationMin: LENGTH,
    timeZone: zone,
    visibility: 'friends',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function rowAt(id: string, start: Date) {
  const [row] = await db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, id), eq(events.startAt, start)))
  return row!
}

async function setRow(id: string, start: Date, set: object): Promise<string> {
  const row = await rowAt(id, start)
  await db.update(events).set(set).where(eq(events.id, row.id))
  return row.id
}

/** The sessions of the day before `day`, of `day` and of the one after, as "+N HH:MM title level". */
async function around(id: string, zone: string, day: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(events)
    .where(eq(events.seriesId, id))
    .orderBy(asc(events.startAt))
  return rows.flatMap(({ startAt, title, visibility }) => {
    const clock = zonedWallClock(zone, startAt!)
    const plus = (Date.UTC(clock.year, clock.month, clock.day) - Date.parse(day)) / DAY_MS
    const time = [clock.hour, clock.minute].map((part) => String(part).padStart(2, '0')).join(':')
    return Math.abs(plus) > 1 ? [] : [`${plus} ${time} ${title} ${visibility}`]
  })
}

const clock = (minutes: number): string =>
  [Math.floor(minutes / HOUR), minutes % HOUR]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')

/** The two ways to give the whole series a title, the second through one of its sessions. */
const renamed: Readonly<Record<string, (id: string, eventId: string) => Promise<unknown>>> = {
  'the series': (id) => updateSeriesFor(OWNER, { id, title: 'Walk' }),
  'all in series': (_, eventId) =>
    updateSeriesOccurrencesFor(OWNER, { eventId, fields: { title: 'Walk' } }),
}

const LATE = 23 * HOUR + 50

describe.each([
  { zone: 'America/New_York', day: '2027-03-14', hours: 23, early: 5 },
  { zone: 'America/New_York', day: '2027-11-07', hours: 25, early: 5 },
  { zone: 'Pacific/Auckland', day: '2027-09-26', hours: 23, early: 5 },
  { zone: 'Pacific/Auckland', day: '2027-04-04', hours: 25, early: 5 },
  // These two change at midnight itself: the first has no 00:05, the last has 23:50 twice.
  { zone: 'America/Santiago', day: '2027-09-05', hours: 23, early: HOUR + 5 },
  { zone: 'America/Santiago', day: '2027-04-03', hours: 25, early: 5 },
])('the day $zone has $hours hours, $day', ({ zone, day, hours, early }) => {
  beforeEach(() => {
    vi.setSystemTime(Date.parse(`${day}T12:00:00Z`) - 5 * DAY_MS)
  })

  it('is that long', () => {
    expect((+at(zone, day, 1, 0) - +at(zone, day, 0, 0)) / HOUR_MS).toBe(hours)
  })

  it.each(
    Object.keys(renamed).flatMap((way) => [
      { way, own: early, other: LATE },
      { way, own: LATE, other: early },
    ]),
  )(
    'holds its two sessions to one sharing, and no other day’s: $way, $own and $other',
    async ({ way, own, other }) => {
      const id = await daily(zone, own)
      // Moved here by hand from a later day, under the name the series takes next.
      const start = at(zone, day, 0, other)
      await setRow(id, at(zone, day, 9, own), {
        title: 'Walk',
        visibility: 'private',
        startAt: start,
        endAt: new Date(+start + LENGTH * MINUTE_MS),
      })
      const { id: eventId } = await rowAt(id, at(zone, day, 1, own))

      expect(await renamed[way]!(id, eventId)).toHaveProperty('data')

      expect(await around(id, zone, day)).toEqual([
        `-1 ${clock(own)} Walk friends`,
        ...[own, other].sort((a, b) => a - b).map((time) => `0 ${clock(time)} Walk private`),
        `1 ${clock(own)} Walk friends`,
      ])
    },
  )
})

describe('a session that moves while a save gives its title to others', () => {
  const zone = 'America/New_York'
  const day = '2027-03-08'
  const own = 9 * HOUR
  const other = 18 * HOUR

  /** A private Walk two days after `day`, moved to `to` right before the batch of the save. */
  async function raced(way: string, to: Date) {
    vi.setSystemTime(Date.parse(`${day}T12:00:00Z`) - 5 * DAY_MS)
    const id = await daily(zone, own)
    const start = at(zone, day, 2, other)
    const moving = await setRow(id, at(zone, day, 9, own), {
      title: 'Walk',
      visibility: 'private',
      startAt: start,
      endAt: new Date(+start + LENGTH * MINUTE_MS),
    })
    const { id: eventId } = await rowAt(id, at(zone, day, 1, own))
    const ran = justBefore('update "event_series"', () =>
      db
        .update(events)
        .set({ startAt: to, endAt: new Date(+to + LENGTH * MINUTE_MS) })
        .where(eq(events.id, moving)),
    )
    const answer = await renamed[way]!(id, eventId)
    expect(ran()).toBe(true)
    return { id, eventId, answer }
  }

  it.each(Object.keys(renamed))('counts on the day it moved to: %s', async (way) => {
    const { id, answer } = await raced(way, at(zone, day, 0, other))

    expect(answer).toHaveProperty('data')
    expect(await around(id, zone, day)).toEqual([
      '-1 09:00 Walk friends',
      '0 09:00 Walk private',
      '0 18:00 Walk private',
      '1 09:00 Walk friends',
    ])
    expect((await rowAt(id, at(zone, day, 2, own))).visibility).toBe('friends')
  })

  it.each([
    ['the series', SERIES_CHANGED],
    ['all in series', SERIES_EDIT_FAILED],
  ])(
    'refuses the save when it moved past every day the save knows, and the next one goes through: %s',
    async (way, refusal) => {
      const { id, eventId, answer } = await raced(way, at(zone, day, FAR_DAYS, other))

      expect(answer).toEqual({ error: refusal })
      expect((await rowAt(id, at(zone, day, 0, own))).title).toBe('Stretch')

      expect(await renamed[way]!(id, eventId)).toHaveProperty('data')
      expect((await rowAt(id, at(zone, day, 0, own))).title).toBe('Walk')
    },
  )
})

describe('a session stored centuries away', () => {
  const zone = 'America/New_York'
  const day = '2027-03-08'
  const own = 9 * HOUR

  it.each([
    ['ahead', '2400-06-01'],
    ['back', '1700-06-01'],
  ])('stops no save, and counts on its day: %s', async (_way, far) => {
    vi.setSystemTime(Date.parse(`${day}T12:00:00Z`) - 5 * DAY_MS)
    const id = await daily(zone, own)
    const [first, second] = [at(zone, far, 0, own), at(zone, far, 0, own + HOUR)]
    const eventId = await setRow(id, at(zone, day, 8, own), { startAt: first })
    await setRow(id, at(zone, day, 9, own), { title: 'Walk', visibility: 'busy', startAt: second })

    expect(await renamed['all in series']!(id, eventId)).toHaveProperty('data')

    expect(await rowAt(id, first)).toMatchObject({ title: 'Walk', visibility: 'busy' })
    expect((await rowAt(id, at(zone, day, 0, own))).visibility).toBe('friends')
  })
})
