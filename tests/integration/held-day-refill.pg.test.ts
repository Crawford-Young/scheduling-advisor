import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A fixed row an ended copy of a meeting left holds a day of the live series
// (#900). Deleting it frees that day (#1119), against a real Postgres: which
// holder counts is one subselect in the DELETE's own RETURNING, and what comes
// back is the generation planner's. The rows that hold at all:
// google-import-released-starts.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, asc, eq, gte, lt, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { logger } from '@/lib/logger'
import { deleteEvents } from '@/server/actions/event-bulk'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { setImportCalendarSelected } from '@/server/google-import/manage'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, recordSql, restoreFetch, statementsOf } from './support/race'

const OWNER = '8f000000-0000-4000-8000-00000000008f'
const STRANGER = '90000000-0000-4000-8000-000000000090'
const ENDED_CAL = 'shared@example.test'
const LIVE_CAL = 'work@example.test'
const UID = 'standup@google.com'
const LIVE_MASTER = 'm-live'
const RELEASED_AT = new Date('2027-01-05T12:00:00Z')
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const NOON = 12
/** How the refill's one write begins (src/server/guarded-generation.ts). */
const REFILL_WRITE = 'with claimed'
const EVENTS_DELETE = 'delete from "events"'
/** `hour` o'clock UTC on the `n`th day from here. */
const at = (n: number, hour: number): Date =>
  new Date(Math.ceil(Date.now() / DAY_MS) * DAY_MS + n * DAY_MS + hour * HOUR_MS)

type NewLink = typeof googleEventLinks.$inferInsert
type NewEvent = typeof events.$inferInsert

async function newSeries(
  userId: string,
  fields: Partial<typeof eventSeries.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Standup',
      freq: 'daily',
      startMinutes: NOON * 60,
      durationMin: 60,
      ...fields,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function newRow(
  seriesId: string | null,
  startAt: Date,
  fields: Partial<NewEvent> = {},
): Promise<string> {
  const endAt = new Date(startAt.getTime() + HOUR_MS)
  const [row] = await db
    .insert(events)
    .values({ userId: OWNER, seriesId, title: 'Kept', startAt, endAt, fixed: true, ...fields })
    .returning({ id: events.id })
  return row!.id
}

const newLink = (
  fields: Partial<NewLink> & Pick<NewLink, 'googleEventId' | 'calendarId' | 'kind'>,
) => db.insert(googleEventLinks).values({ userId: OWNER, etag: '"1"', icalUid: UID, ...fields })

/** The meeting live in one calendar, and the copy of it Google ended in the other. */
async function importMeeting(
  userId: string,
  fields: Partial<typeof eventSeries.$inferInsert> = {},
): Promise<{ live: string; ended: string }> {
  await db.insert(googleImportCalendars).values(
    [ENDED_CAL, LIVE_CAL].map((calendarId) => ({
      userId,
      calendarId,
      summary: 'Standup',
      accessRole: 'owner' as const,
    })),
  )
  const live = await newSeries(userId, fields)
  const ended = await newSeries(userId, { until: new Date(Date.now() - DAY_MS) })
  await newLink({
    userId,
    googleEventId: LIVE_MASTER,
    calendarId: LIVE_CAL,
    kind: 'series',
    seriesId: live,
    state: 'active',
  })
  await newLink({
    userId,
    googleEventId: 'm-ended',
    calendarId: ENDED_CAL,
    kind: 'series',
    seriesId: ended,
    state: 'detached',
    releasedAt: RELEASED_AT,
  })
  return { live, ended }
}

/** Where the live series stands from `from` to `to`, in order. */
async function startsIn(seriesId: string, from: Date, to: Date): Promise<string[]> {
  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gte(events.startAt, from), lt(events.startAt, to)))
    .orderBy(asc(events.startAt))
  return rows.map((row) => row.startAt!.toISOString())
}
const startsOn = (seriesId: string, n: number) => startsIn(seriesId, at(n, 0), at(n + 1, 0))
const iso = (...dates: readonly Date[]): string[] => dates.map((date) => date.toISOString())
const everyRow = () => db.select().from(events).orderBy(asc(events.id))
const markOf = async (id: string) =>
  (await db.select().from(eventSeries).where(eq(eventSeries.id, id)))[0]!.generatedThrough

beforeAll(async () => {
  await resetDatabase()
})
afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test' },
    { id: STRANGER, email: 'stranger@example.test' },
  ])
})

const DELETED = { data: { success: true } }

describe('deleting a row that holds a day of the live series', () => {
  it('fills the day it was moved onto, once a rebuild had left that day to it', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, NOON))
    await generateEvents(OWNER)
    const [startAt, endAt] = iso(at(5, 9), at(5, 10))
    // A fixed row moves only once it is released, then is fixed again where it stands.
    for (const edit of [{ startAt, endAt, fixed: false }, { fixed: true }])
      expect(await updateEventFor(OWNER, { id: kept, ...edit })).toHaveProperty('data')
    expect(await updateSeriesFor(OWNER, { id: live, startMinutes: 13 * 60 })).toHaveProperty('data')
    expect(await startsOn(live, 5)).toEqual([])
    const mark = await markOf(live)

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(await startsOn(live, 5)).toEqual(iso(at(5, 13)))
    // Its one day alone, and the sweep's mark is where it was.
    expect(await startsIn(live, at(4, 0), at(7, 0))).toEqual(iso(at(4, 13), at(5, 13), at(6, 13)))
    expect(await markOf(live)).toEqual(mark)
    await generateEvents(OWNER)
    expect(await startsOn(live, 5)).toEqual(iso(at(5, 13)))
  })

  it('leaves the day empty when the live occurrence would start where the deleted row stood', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, NOON))
    await generateEvents(OWNER)

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(await startsIn(live, at(2, 0), at(5, 0))).toEqual(iso(at(2, NOON), at(4, NOON)))
  })

  it('fills the day of a checked-in one, out of its series since', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(null, at(3, 9))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: kept,
      seriesId: ended,
      occurredAt: RELEASED_AT,
      results: [],
    })
    await generateEvents(OWNER)
    expect(await startsOn(live, 3)).toEqual([])

    await deleteEventFor(OWNER, { id: kept })

    expect(await startsOn(live, 3)).toEqual(iso(at(3, NOON)))
  })

  it('fills the local day of the series, not the UTC one', async () => {
    const { live, ended } = await importMeeting(OWNER, { timeZone: 'Asia/Tokyo' })
    // 05:00 in Tokyo on the 4th day, whose noon is 03:00 UTC.
    const kept = await newRow(ended, at(3, 20))
    await generateEvents(OWNER)
    expect(await startsIn(live, at(3, 0), at(5, 0))).toEqual(iso(at(3, 3)))

    await deleteEventFor(OWNER, { id: kept })

    expect(await startsIn(live, at(3, 0), at(5, 0))).toEqual(iso(at(3, 3), at(4, 3)))
  })

  it('fills every day still ahead in the span of an all-day one under way', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(-3, 0), { allDay: true, endAt: new Date(+at(3, 0) - 1) })
    await generateEvents(OWNER)
    expect(await startsIn(live, at(-3, 0), at(4, 0))).toEqual(iso(at(3, NOON)))
    const before = new Date()

    await deleteEventFor(OWNER, { id: kept })

    const ahead = [-1, 0, 1, 2, 3].map((n) => at(n, NOON)).filter((start) => start > before)
    expect(await startsIn(live, at(-3, 0), at(4, 0))).toEqual(iso(...ahead))
  })

  it.each<[string, (ids: { live: string; ended: string }) => Promise<unknown>]>([
    ['a second kept row', ({ ended }) => newRow(ended, at(3, 18))],
    [
      'a second kept all-day row',
      ({ ended }) => newRow(ended, at(3, 0), { allDay: true, endAt: at(3, 23) }),
    ],
    [
      'a copy Google has ended as well',
      async ({ live }) => {
        await db
          .update(googleEventLinks)
          .set({ releasedAt: RELEASED_AT, state: 'detached' })
          .where(eq(googleEventLinks.googleEventId, LIVE_MASTER))
        await db.update(eventSeries).set({ until: new Date() }).where(eq(eventSeries.id, live))
      },
    ],
    ['an occurrence of its own moved there', ({ live }) => newRow(live, at(3, 20))],
    [
      'an occurrence of its own already done',
      ({ live }) => newRow(live, at(3, 1), { fixed: false, status: 'completed' }),
    ],
    [
      'a slot Google cancelled',
      () =>
        newLink({
          googleEventId: 'cancelled',
          calendarId: LIVE_CAL,
          kind: 'override',
          recurringEventId: LIVE_MASTER,
          originalStartAt: at(3, NOON),
        }),
    ],
    [
      'the end of the series',
      ({ live }) =>
        db
          .update(eventSeries)
          .set({ until: at(3, 0) })
          .where(eq(eventSeries.id, live)),
    ],
    [
      'the first day of the series',
      ({ live }) =>
        db
          .update(eventSeries)
          .set({ startsAt: at(4, NOON) })
          .where(eq(eventSeries.id, live)),
    ],
    [
      'a mark the sweep has not brought there',
      ({ live }) =>
        db
          .update(eventSeries)
          .set({ generatedThrough: at(2, 0) })
          .where(eq(eventSeries.id, live)),
    ],
  ])('leaves the day empty for %s', async (_, block) => {
    const ids = await importMeeting(OWNER)
    const kept = await newRow(ids.ended, at(3, 9))
    await generateEvents(OWNER)
    await block(ids)
    const before = await startsIn(ids.live, at(0, 0), at(9, 0))

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(await startsIn(ids.live, at(0, 0), at(9, 0))).toEqual(before)
  })

  it('touches no other person’s series of the same meeting', async () => {
    const mine = await importMeeting(OWNER)
    const theirs = await importMeeting(STRANGER)
    const kept = await newRow(mine.ended, at(3, 9))
    await newRow(theirs.ended, at(3, 9), { userId: STRANGER })
    await generateEvents(OWNER)
    await generateEvents(STRANGER)

    expect(await deleteEventFor(STRANGER, { id: kept })).toEqual({ error: 'Not found' })
    expect(await startsOn(mine.live, 3)).toEqual([])
    await deleteEventFor(OWNER, { id: kept })

    expect(await startsOn(mine.live, 3)).toEqual(iso(at(3, NOON)))
    expect(await startsOn(theirs.live, 3)).toEqual([])
  })

  it.each<[string, (ids: { live: string; ended: string }) => Promise<string>]>([
    ['one of the live series', ({ live }) => newRow(live, at(3, 9))],
    ['a fixed one-off', () => newRow(null, at(3, 9))],
    ['a kept row that is not fixed', ({ ended }) => newRow(ended, at(3, 9), { fixed: false })],
    ['a kept row already past', ({ ended }) => newRow(ended, new Date(Date.now() - 2 * HOUR_MS))],
  ])('sends the one DELETE for %s, and adds nothing', async (_, plant) => {
    const ids = await importMeeting(OWNER)
    await generateEvents(OWNER)
    // The day is open, so a refill of it would show.
    await db.delete(events).where(gte(events.startAt, at(3, 0)))
    const id = await plant(ids)
    const others = (await everyRow()).filter((row) => row.id !== id)

    const sent = recordSql()
    expect(await deleteEventFor(OWNER, { id })).toEqual(DELETED)
    restoreFetch()

    expect(sent).toHaveLength(1)
    expect(await everyRow()).toEqual(others)
  })
})

describe('a series that keeps generating once its calendar is deselected', () => {
  it('gets its day back too', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, 9))
    await generateEvents(OWNER)
    await setImportCalendarSelected(OWNER, LIVE_CAL, false, new Date())
    expect(await startsOn(live, 3)).toEqual([])

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(await startsIn(live, at(2, 0), at(5, 0))).toEqual(
      iso(at(2, NOON), at(3, NOON), at(4, NOON)),
    )
  })
})

describe('a day the clocks change', () => {
  it('is filled from its own midnight to the next, an hour short', async () => {
    // New York goes to summer time on 2027-03-14, a day of 23 hours.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-01T12:00:00Z') })
    const { live, ended } = await importMeeting(OWNER, {
      timeZone: 'America/New_York',
      startMinutes: 30,
    })
    // 23:30 on the 14th there.
    const kept = await newRow(ended, new Date('2027-03-15T03:30:00Z'))
    await generateEvents(OWNER)
    const nextDay = new Date('2027-03-15T04:30:00Z')
    await db.delete(events).where(and(eq(events.seriesId, live), eq(events.startAt, nextDay)))

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    // 00:30 on the 13th, 14th and 16th; the 15th is as the person left it.
    const around = [new Date('2027-03-13T00:00:00Z'), new Date('2027-03-17T00:00:00Z')] as const
    expect(await startsIn(live, ...around)).toEqual([
      '2027-03-13T05:30:00.000Z',
      '2027-03-14T05:30:00.000Z',
      '2027-03-16T04:30:00.000Z',
    ])
  })
})

/** Holds the first `count` refill writes back until every one of them is ready to go. */
function refillsMeet(count: number): () => number {
  const plain = globalThis.fetch
  let waiting = 0
  let open = (): void => undefined
  const all = new Promise<void>((resolve) => {
    open = resolve
  })
  globalThis.fetch = async (input, init) => {
    if (statementsOf(init).some((text) => text.startsWith(REFILL_WRITE))) {
      waiting += 1
      if (waiting === count) open()
      await all
    }
    return plain(input, init)
  }
  return () => waiting
}

describe('another write to the series lands before the refill’s own', () => {
  it('fills both days of two deletes at once, each day once', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = [await newRow(ended, at(3, 9)), await newRow(ended, at(5, 9))]
    await generateEvents(OWNER)
    const writes = refillsMeet(kept.length)

    const answers = await Promise.all(kept.map((id) => deleteEventFor(OWNER, { id })))

    expect(answers).toEqual([DELETED, DELETED])
    // The two, and the one more of the delete that lost.
    expect(writes()).toBe(3)
    expect(await startsIn(live, at(2, 0), at(7, 0))).toEqual(
      iso(...[2, 3, 4, 5, 6].map((n) => at(n, NOON))),
    )
  })

  it('fills the day after a sweep moved the mark', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, 9))
    await generateEvents(OWNER)
    const mark = await markOf(live)
    const swept = justBefore(REFILL_WRITE, () => generateEvents(OWNER))

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(swept()).toBe(true)
    expect(+(await markOf(live))!).toBeGreaterThan(+mark!)
    expect(await startsIn(live, at(2, 0), at(5, 0))).toEqual(
      iso(at(2, NOON), at(3, NOON), at(4, NOON)),
    )
  })

  it('leaves the day to an occurrence that write put there', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, 9))
    await generateEvents(OWNER)
    // The rule edit rebuilds the freed day itself, at the new time.
    const edited = justBefore(REFILL_WRITE, () =>
      updateSeriesFor(OWNER, { id: live, startMinutes: 13 * 60 }),
    )

    expect(await deleteEventFor(OWNER, { id: kept })).toEqual(DELETED)

    expect(edited()).toBe(true)
    expect(await startsIn(live, at(2, 0), at(5, 0))).toEqual(iso(at(2, 13), at(3, 13), at(4, 13)))
  })
})

describe('deleting a selection', () => {
  it('fills every day the selected rows held, in one write for the series', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const ids = [
      await newRow(ended, at(2, 9)),
      // Two on one day, which an all-day one holds as well.
      await newRow(ended, at(4, 9)),
      await newRow(ended, at(4, 18)),
      await newRow(ended, at(4, 0), { allDay: true, endAt: new Date(+at(6, 0) - 1) }),
      await newRow(null, at(4, 20), { fixed: false }),
    ]
    const left = await newRow(ended, at(7, 9))
    await generateEvents(OWNER)
    expect(await startsIn(live, at(1, 0), at(9, 0))).toEqual(
      iso(at(1, NOON), at(3, NOON), at(6, NOON), at(8, NOON)),
    )

    const sent = recordSql()
    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: ids.length } })
    restoreFetch()

    expect(sent.filter((text) => text.startsWith(EVENTS_DELETE))).toHaveLength(1)
    expect(sent.filter((text) => text.startsWith(REFILL_WRITE))).toHaveLength(1)
    // The row that was not selected still holds its day.
    expect(await startsIn(live, at(1, 0), at(9, 0))).toEqual(
      iso(...[1, 2, 3, 4, 5, 6, 8].map((n) => at(n, NOON))),
    )
    expect((await everyRow()).map((row) => row.id)).toContain(left)
  })

  it('does not bring back an occurrence of the live series selected with the row', async () => {
    const { live, ended } = await importMeeting(OWNER)
    await generateEvents(OWNER)
    const [own] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, live), eq(events.startAt, at(3, NOON))))
    const ids = [own!.id, await newRow(ended, at(3, 9))]

    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: 2 } })

    expect(await startsOn(live, 3)).toEqual([])
  })

  it('does not bring back an occurrence left on a series merged into it, at any depth', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const until = new Date(Date.now() - DAY_MS)
    const merged = await newSeries(OWNER, { until, mergedIntoId: live })
    const deeper = await newSeries(OWNER, { until, mergedIntoId: merged })
    const unrelated = await newSeries(OWNER, { until })
    const done = { fixed: false, status: 'completed' } as const
    const ids = [
      await newRow(merged, at(3, NOON), done),
      await newRow(deeper, at(5, NOON), done),
      await newRow(unrelated, at(7, NOON), done),
    ]
    for (const n of [3, 5, 7]) ids.push(await newRow(ended, at(n, 9)))
    await generateEvents(OWNER)

    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: ids.length } })

    expect(await startsIn(live, at(2, 0), at(9, 0))).toEqual(
      iso(...[2, 4, 6, 7, 8].map((n) => at(n, NOON))),
    )
  })

  it('sends as many statements for many rows of one series as for two', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const few = [await newRow(ended, at(2, 9)), await newRow(ended, at(3, 9))]
    const many: string[] = []
    for (let n = 5; n < 13; n += 1) many.push(await newRow(ended, at(n, 9)))
    await generateEvents(OWNER)

    const counts: number[] = []
    for (const ids of [few, many]) {
      const sent = recordSql()
      expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: ids.length } })
      restoreFetch()
      counts.push(sent.length)
    }

    expect(counts[1]).toBe(counts[0])
    expect(await startsIn(live, at(2, 0), at(13, 0))).toEqual(
      iso(...Array.from({ length: 11 }, (_, i) => at(i + 2, NOON))),
    )
  })

  it('lets a row of the series’ own hold only the days it would hold alone', async () => {
    const { live, ended } = await importMeeting(OWNER)
    const ids: string[] = []
    for (const n of [3, 4, 6, 9]) ids.push(await newRow(ended, at(n, 8)))
    await generateEvents(OWNER)
    // All-day from the 2nd, under way as the 3rd opens and over before the 4th.
    await newRow(live, at(2, 0), { allDay: true, endAt: new Date(+at(4, 0) - 1) })
    await newRow(live, at(6, 20))
    // Overnight and past noon, but timed: it holds the day it starts on, not the next.
    await newRow(live, at(8, 20), { endAt: at(9, 14) })

    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: ids.length } })

    expect(await startsOn(live, 3)).toEqual([])
    expect(await startsOn(live, 4)).toEqual(iso(at(4, NOON)))
    expect(await startsOn(live, 6)).toEqual(iso(at(6, 20)))
    expect(await startsOn(live, 9)).toEqual(iso(at(9, NOON)))
  })

  it('counts a row of the series’ own that starts or ends as the day opens', async () => {
    const { live, ended } = await importMeeting(OWNER, { startMinutes: 0 })
    const ids: string[] = []
    for (const n of [3, 6]) ids.push(await newRow(ended, at(n, 8)))
    await generateEvents(OWNER)
    await newRow(live, at(3, 0))
    await newRow(live, at(5, 1), { allDay: true, endAt: at(6, 0) })

    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: ids.length } })

    expect(await startsOn(live, 3)).toEqual(iso(at(3, 0)))
    expect(await startsOn(live, 6)).toEqual([])
  })

  it('leaves everything as it was without the confirmation', async () => {
    const { ended } = await importMeeting(OWNER)
    const ids = [await newRow(ended, at(3, 9))]
    await generateEvents(OWNER)
    const before = await everyRow()

    expect(await deleteEvents({ ids })).toHaveProperty('error')

    expect(await everyRow()).toEqual(before)
  })

  it('sends its read and its DELETE alone when no row held a day', async () => {
    const { ended } = await importMeeting(OWNER)
    await generateEvents(OWNER)
    const ids = [
      await newRow(null, at(3, 9)),
      await newRow(ended, at(4, 9), { fixed: false }),
      await newRow(ended, new Date(Date.now() - 2 * HOUR_MS)),
    ]

    const sent = recordSql()
    expect(await deleteEvents({ ids, allowFixed: true })).toEqual({ data: { count: 3 } })

    expect(sent).toHaveLength(2)
  })
})

describe('a refill Postgres refuses', () => {
  const dropRefusal = () => db.execute(sql`drop function if exists refuse_refill() cascade`)
  afterEach(dropRefusal)

  it.each<[string, (id: string) => Promise<unknown>, unknown]>([
    ['one event', (id) => deleteEventFor(OWNER, { id }), DELETED],
    ['a selection', (id) => deleteEvents({ ids: [id], allowFixed: true }), { data: { count: 1 } }],
  ])('leaves the delete of %s done, and is logged', async (_, remove, answer) => {
    const { live, ended } = await importMeeting(OWNER)
    const kept = await newRow(ended, at(3, 9))
    await generateEvents(OWNER)
    const others = (await everyRow()).filter((row) => row.id !== kept)
    await db.execute(sql`create function refuse_refill() returns trigger language plpgsql
      as $$ begin raise exception 'refused'; end $$`)
    await db.execute(sql`create trigger refuse_refill before insert on events
      for each row execute function refuse_refill()`)
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => undefined)

    expect(await remove(kept)).toEqual(answer)

    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER, eventIds: [kept] }),
      expect.any(String),
    )
    expect(await everyRow()).toEqual(others)
    expect(await startsOn(live, 3)).toEqual([])
  })
})
