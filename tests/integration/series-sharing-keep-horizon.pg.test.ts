import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series save that opens the series and leaves its upcoming sessions as they
// are (`upcomingSharing`, src/server/core/series-keep.ts), where the new time or
// day of the last ones is past the last day generated so far, against a real
// Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests"): the
// save makes those itself, and the nights after it make only new ones.
// Only the clock, `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { OWNER, resetOwner, seriesRow } from './series-sharing-fixture'

const DAY_MS = 86_400_000
/** A Wednesday, 10:20: the sessions of 07:00 are made through Wednesday 4 August. */
const NOW = Date.parse('2027-06-09T10:20:00.000Z')
const MORNING = 420
const EVENING = 1080
const NIGHTS = 14
const [SUN, MON, TUE, WED, THU, FRI, SAT] = [0, 1, 2, 3, 4, 5, 6]

async function seed(rule: object): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  const made = await createSeriesFor(OWNER, {
    title: 'Evening walk',
    startMinutes: MORNING,
    durationMin: 60,
    timeZone: 'UTC',
    visibility: 'private',
    ...rule,
  })
  if (!('data' in made)) throw new Error(JSON.stringify(made))
  return made.data.id
}

const open = async (id: string, change: object): Promise<void> => {
  expect(await updateSeriesFor(OWNER, { id, visibility: 'friends', ...change })).toHaveProperty(
    'data',
  )
}

/** The upcoming sessions from `day` on, one line each. */
async function from(seriesId: string, day: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date(`${day}T00:00:00Z`))))
    .orderBy(asc(events.startAt))
  return rows.map(
    ({ startAt, visibility }) => `${startAt!.toISOString().slice(5, 16)} ${visibility}`,
  )
}

async function nights(count: number): Promise<void> {
  for (let night = 1; night <= count; night += 1) {
    vi.setSystemTime(NOW + night * DAY_MS)
    await generateEvents(OWNER)
  }
}

beforeAll(resetOwner)
afterEach(() => {
  vi.useRealTimers()
})

describe('a save that moves the last sessions past the last day generated', () => {
  it('a later time: the last day keeps its session, and the next night makes a new one', async () => {
    const seriesId = await seed({ freq: 'daily' })

    await open(seriesId, { startMinutes: EVENING })

    const kept = ['08-03T18:00 private', '08-04T18:00 private']
    expect(await from(seriesId, '2027-08-03')).toEqual(kept)
    await nights(2)
    expect(await from(seriesId, '2027-08-03')).toEqual([...kept, '08-05T18:00 friends'])
  })

  it.each([
    ['one day of two', [MON, TUE], [MON, THU], ['08-02 private', '08-05 private', '08-09 friends']],
    [
      'the day before the last one',
      [MON, TUE],
      [TUE, THU],
      ['08-03 private', '08-05 private', '08-10 friends'],
    ],
    [
      'every day',
      [MON, TUE, WED],
      [THU, FRI, SAT],
      ['08-05 private', '08-06 private', '08-07 private', '08-12 friends'],
    ],
    ['to a day of the next week', [SUN], [MON], ['08-02 private', '08-09 friends']],
    [
      'a day more, none less',
      [MON],
      [MON, THU],
      ['08-02 private', '08-05 friends', '08-09 friends'],
    ],
  ])('other weekdays, %s', async (_name, weekdays, others, expected) => {
    const seriesId = await seed({ freq: 'weekly', weekdays })

    await open(seriesId, { weekdays: others })
    await nights(NIGHTS)

    const made = (await from(seriesId, '2027-08-02')).map((line) => line.replace('T07:00', ''))
    expect(made.slice(0, expected.length)).toEqual(expected)
  })

  it('another day of the month', async () => {
    const seriesId = await seed({ freq: 'monthly', dayOfMonth: 1 })

    await open(seriesId, { dayOfMonth: 28 })

    expect(await from(seriesId, '2027-07-01')).toEqual([
      '07-28T07:00 private',
      '08-28T07:00 private',
    ])
  })

  it('goes no further than the sessions the rule made, and not past the end', async () => {
    const seriesId = await seed({ freq: 'daily' })
    const [first] = await db.select().from(events).where(eq(events.seriesId, seriesId)).limit(1)
    // A session taken far ahead by hand, with no day of its own recorded.
    await db
      .update(events)
      .set({ startAt: new Date('2028-01-03T07:00:00Z'), endAt: new Date('2028-01-03T08:00:00Z') })
      .where(eq(events.id, first!.id))

    await open(seriesId, { startMinutes: EVENING, until: new Date('2027-08-04T12:00:00Z') })

    expect(await from(seriesId, '2027-08-03')).toEqual(['08-03T18:00 private'])
    expect((await seriesRow(seriesId)).generatedThrough).toEqual(new Date('2027-08-04T12:00:00Z'))
  })

  it('a time of one weekday opened and moved later: the other days go on as they were', async () => {
    const own = (shared: boolean, startMinutes: number) => ({
      dayVariants: [
        { weekday: WED, startMinutes, details: [{ id: 'n1', kind: 'note', text: 'One', shared }] },
      ],
    })
    const seriesId = await seed({ freq: 'daily', visibility: 'friends', ...own(false, MORNING) })

    expect(await updateSeriesFor(OWNER, { id: seriesId, ...own(true, EVENING) })).toHaveProperty(
      'data',
    )
    await nights(1)

    expect(await from(seriesId, '2027-08-03')).toEqual([
      '08-03T07:00 friends',
      '08-04T18:00 friends',
      '08-05T07:00 friends',
    ])
    const [last] = await db
      .select()
      .from(events)
      .where(eq(events.startAt, new Date('2027-08-04T18:00:00Z')))
    expect(last!.details.map(({ shared }) => shared)).toEqual([false])
  })

  it('the session of the first day has begun: it stays, and the upcoming ones move', async () => {
    const seriesId = await seed({
      freq: 'daily',
      anchorStartAt: '2027-06-09T07:00:00.000Z',
      remindMinutesBefore: 10,
    })
    const made = async () => {
      const rows = await db
        .select()
        .from(events)
        .where(eq(events.seriesId, seriesId))
        .orderBy(asc(events.startAt))
      return rows.map(
        ({ startAt, visibility, reminderSentAt }) =>
          `${startAt!.toISOString().slice(5, 16)} ${visibility}${reminderSentAt ? ' reminded' : ''}`,
      )
    }
    const begun = '06-09T07:00 private reminded'
    const before = await made()
    expect(before.slice(0, 2)).toEqual([begun, '06-10T07:00 private'])

    await open(seriesId, { startMinutes: EVENING })

    expect(await made()).toEqual([
      begun,
      ...before.slice(1).map((line) => line.replace('T07:00', 'T18:00')),
    ])
  })
})
