import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// "All in series" on an all-day event of a New York rule, saved from a browser
// in another zone (cybond-specs#74), on a real Postgres. The time is worked out
// as the calendar does (`ownDaysOf`), then stored by core: the rule moves by
// whole days and still starts at its own midnight.
// Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { ownDaysOf } from '@/components/calendar/own-days'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '74000000-0000-4000-8000-000000000074'
const NEW_YORK = 'America/New_York'
const DAY_MINUTES = 1439
const MONDAY = 1
const TUESDAY = 2
const browserZone = process.env['TZ']

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-all-day@example.test', name: 'Owner', username: 'pg_all_day' })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterAll(() => {
  if (browserZone === undefined) delete process.env['TZ']
  else process.env['TZ'] = browserZone
})

/** Mondays, all day in New York; the sessions' own midnights are given. */
async function mondays(starts: readonly string[], ends: readonly string[]): Promise<string> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Market day',
      freq: 'weekly',
      weekdays: [MONDAY],
      startMinutes: 0,
      durationMin: DAY_MINUTES,
      timeZone: NEW_YORK,
      generatedThrough: new Date('2027-12-31T00:00:00.000Z'),
    })
    .returning({ id: eventSeries.id })
  await db.insert(events).values(
    starts.map((start, i) => ({
      userId: OWNER,
      seriesId: series!.id,
      title: 'Market day',
      startAt: new Date(start),
      endAt: new Date(ends[i]!),
      allDay: true,
    })),
  )
  return series!.id
}

const sessionsOf = async (
  seriesId: string,
): Promise<{ readonly id: string; readonly start: string; readonly end: string }[]> =>
  (
    await db
      .select({ id: events.id, start: events.startAt, end: events.endAt })
      .from(events)
      .where(eq(events.seriesId, seriesId))
      .orderBy(asc(events.startAt))
  ).map(({ id, start, end }) => ({ id, start: start!.toISOString(), end: end!.toISOString() }))

/** The first session's form in `zone`, given the dates picked there, then "All in series". */
async function save(
  seriesId: string,
  zone: string,
  pick: { readonly from: readonly [number, number, number]; readonly days: number },
): Promise<void> {
  process.env['TZ'] = zone
  const [first] = await sessionsOf(seriesId)
  const days = ownDaysOf([{ ...first!, allDay: true }])
  const shown = { startAt: days.rows[0]!.start, endAt: days.rows[0]!.end, allDay: true }
  const [year, month, day] = pick.from
  const answer = await days.savingInSeries(first!.id, NEW_YORK, (time, timeSeen) =>
    updateSeriesOccurrencesFor(OWNER, { eventId: first!.id, ...time, timeSeen }),
  )(
    {
      startAt: new Date(year, month, day).toISOString(),
      endAt: new Date(year, month, day + pick.days - 1, 23, 59).toISOString(),
      allDay: true,
    },
    shown,
  )
  expect(answer).toHaveProperty('data')
}

const ruleOf = async (
  seriesId: string,
): Promise<{ weekdays: unknown; startMinutes: number; durationMin: number }> => {
  const [rule] = await db
    .select({
      weekdays: eventSeries.weekdays,
      startMinutes: eventSeries.startMinutes,
      durationMin: eventSeries.durationMin,
    })
    .from(eventSeries)
    .where(eq(eventSeries.id, seriesId))
  return rule!
}

describe.each(['Europe/London', 'America/Chicago', 'Asia/Tokyo', NEW_YORK])(
  '"All in series" on a New York all-day series, from %s',
  (zone) => {
    it('moves every session one day on, midnight to midnight there', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-01T12:00:00.000Z') })
      const id = await mondays(
        ['2027-01-04T05:00:00.000Z', '2027-01-11T05:00:00.000Z'],
        ['2027-01-05T04:59:00.000Z', '2027-01-12T04:59:00.000Z'],
      )
      await save(id, zone, { from: [2027, 0, 5], days: 1 })
      expect(await ruleOf(id)).toEqual({
        weekdays: [TUESDAY],
        startMinutes: 0,
        durationMin: DAY_MINUTES,
      })
      expect(await sessionsOf(id)).toMatchObject([
        { start: '2027-01-05T05:00:00.000Z', end: '2027-01-06T04:59:00.000Z' },
        { start: '2027-01-12T05:00:00.000Z', end: '2027-01-13T04:59:00.000Z' },
      ])
    })

    it('does the same where New York’s clocks change between the sessions', async () => {
      // Forward on March 14, 2027; London and Tokyo are not on the same change.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-01T12:00:00.000Z') })
      const id = await mondays(
        ['2027-03-08T05:00:00.000Z', '2027-03-15T04:00:00.000Z'],
        ['2027-03-09T04:59:00.000Z', '2027-03-16T03:59:00.000Z'],
      )
      await save(id, zone, { from: [2027, 2, 9], days: 1 })
      expect(await ruleOf(id)).toMatchObject({ weekdays: [TUESDAY], startMinutes: 0 })
      expect(await sessionsOf(id)).toMatchObject([
        { start: '2027-03-09T05:00:00.000Z', end: '2027-03-10T04:59:00.000Z' },
        { start: '2027-03-16T04:00:00.000Z', end: '2027-03-17T03:59:00.000Z' },
      ])
    })

    it('moves one session itself over the clock change', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-01T12:00:00.000Z') })
      const id = await mondays(['2027-03-08T05:00:00.000Z'], ['2027-03-09T04:59:00.000Z'])
      await save(id, zone, { from: [2027, 2, 16], days: 1 })
      expect(await ruleOf(id)).toMatchObject({ weekdays: [TUESDAY], startMinutes: 0 })
      expect(await sessionsOf(id)).toMatchObject([
        { start: '2027-03-16T04:00:00.000Z', end: '2027-03-17T03:59:00.000Z' },
      ])
    })
  },
)
