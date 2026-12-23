import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A fixed row an ended copy of a meeting left holds a day of the live series
// (#900). Deleting it frees that day (#1119), against a real Postgres: which
// holder counts is one subselect in the DELETE's own RETURNING, and what comes
// back is the generation planner's. The rows that hold at all:
// google-import-released-starts.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gte, lt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { recordSql, restoreFetch } from './support/race'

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
afterEach(restoreFetch)

beforeEach(async () => {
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
      () =>
        db
          .update(googleEventLinks)
          .set({ releasedAt: RELEASED_AT, state: 'detached' })
          .where(eq(googleEventLinks.googleEventId, LIVE_MASTER)),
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
