import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging a series the Google Calendar import made (cybond-specs#90) against a
// real Postgres: the merge takes it off the import, no later sync brings it
// back, overwrites or doubles it, and Undo puts it back as it was. The real
// sync, merge, sweep and calendar writes run; only the Google read client,
// `next/cache` and `server-only` are mocked. Every title here is invented.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { deleteEventFor } from '@/server/core/events'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { restoreImport } from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '90000000-0000-4000-8000-000000000090'
const CAL = 'person@example.com'
const MASTER = 'walk0001'
const MS_PER_DAY = 86_400_000
const HOUR = 60
const TODAY = new Date(new Date().setUTCHours(0, 0, 0, 0)).getTime()

/** 06:00 UTC, `days` from today, moved by `minutes`. */
const at = (days: number, minutes = 0): Date =>
  new Date(TODAY + days * MS_PER_DAY + (6 * HOUR + minutes) * 60_000)
const googleTime = (when: Date) => ({ dateTime: when.toISOString(), timeZone: 'UTC' })

function item(fields: Record<string, unknown>, start = at(-7), length = 30): GoogleEvent {
  return {
    id: MASTER,
    status: 'confirmed',
    etag: `"${JSON.stringify(fields).length}-${start.getTime()}"`,
    updated: new Date().toISOString(),
    summary: 'Walk',
    iCalUID: `${MASTER}@google.com`,
    start: googleTime(start),
    end: googleTime(new Date(start.getTime() + length * 60_000)),
    eventType: 'default',
    ...fields,
  } as unknown as GoogleEvent
}

const DAILY = { recurrence: ['RRULE:FREQ=DAILY'] }
const child = (days: number, fields: Record<string, unknown>, start = at(days)): GoogleEvent => {
  const id = `${MASTER}_${at(days)
    .toISOString()
    .replace(/[-:]|\.\d+/g, '')}`
  return item(
    { id, recurringEventId: MASTER, originalStartTime: googleTime(at(days)), ...fields },
    start,
  )
}
const walk = item(DAILY)
const cancelled = child(4, { status: 'cancelled' })
const moved = child(6, { summary: 'Walk far' }, at(6, 2 * HOUR))
const LISTED = [walk, cancelled, moved]

/** One sync that reads `listed`, on a delta or a full list as the stored token says. */
async function sync(listed: readonly GoogleEvent[]): Promise<void> {
  read.listGoogleEvents.mockResolvedValue({
    kind: 'events',
    events: listed,
    nextSyncToken: `token-${Math.random()}`,
  })
  const outcome = await syncGoogleCalendar(OWNER, CAL, new Date())
  expect(JSON.stringify(outcome)).not.toMatch(/error|failed/i)
}

/** Everything the person has: what a later sync has to leave as it is. */
async function standing() {
  const [rows, series] = await Promise.all([
    db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id)),
    db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER)).orderBy(asc(eventSeries.id)),
  ])
  return { rows, series }
}

const linksNow = () =>
  db
    .select({ link: googleEventLinks, stamp: sql<string>`${googleEventLinks.updatedAt}::text` })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.userId, OWNER))
    .orderBy(asc(googleEventLinks.googleEventId))

/** What each event and rule is, without the stamps a merge and its Undo move. */
async function shape() {
  const { rows, series } = await standing()
  return {
    rows: rows.map((row) => ({ ...row, updatedAt: null })),
    series: series.map((row) => ({ ...row, updatedAt: null })),
  }
}

async function importedId(): Promise<string> {
  const [link] = await db
    .select({ id: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, MASTER)))
  return link!.id!
}

async function ownSeries(title = 'Stretch'): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [1],
    startMinutes: 20 * HOUR,
    durationMin: 30,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function merge(...seriesIds: string[]): Promise<{ seriesId: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Moving' })
  if (!('data' in result)) throw new Error(JSON.stringify(result))
  return result.data
}

const restore = () => restoreImport(OWNER, CAL, new Date())
const undo = (mergeId: string) => undoSeriesMergeFor(OWNER, { mergeId })
const upcomingOf = async (seriesId: string) =>
  (await standing()).rows.filter((row) => row.seriesId === seriesId && row.startAt! > new Date())
/** The upcoming sessions of every series at Walk's own time, by day from today. */
const walkDays = async (): Promise<number[]> =>
  (await standing()).rows
    .filter((row) => row.startAt! > new Date() && row.startAt!.getUTCHours() === 6)
    .map((row) => Math.round((row.startAt!.getTime() - at(0).getTime()) / MS_PER_DAY))
    .sort((a, b) => a - b)
/** Deletes the session at Walk's time on `days`, as the person does. */
async function deleteDay(days: number): Promise<void> {
  const row = (await standing()).rows.find(({ startAt }) => +startAt! === +at(days))
  expect(await deleteEventFor(OWNER, { id: row!.id })).toHaveProperty('data')
}
/** The weekly run, `days` from now. */
async function sweepIn(days: number): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.now() + days * MS_PER_DAY) })
  await generateEvents(OWNER)
  vi.useRealTimers()
}
const expireToken = () =>
  db
    .update(googleImportCalendars)
    .set({ syncToken: null })
    .where(eq(googleImportCalendars.userId, OWNER))

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-90@example.test', name: 'Person' })
})

afterEach(() => {
  vi.useRealTimers()
})

let google: string
let own: string

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  await sync(LISTED)
  google = await importedId()
  own = await ownSeries()
})

/** What Google makes of "this and following" on `days`: the new series' id, and its fields. */
const compact = (when: Date): string => when.toISOString().replace(/[-:]|\.\d+|Z/g, '')
const tailId = (days: number): string => `${MASTER}_R${compact(at(days))}`
const tail = (days: number, fields: Record<string, unknown> = {}, minutes = 0): GoogleEvent =>
  item(
    {
      ...DAILY,
      id: tailId(days),
      iCalUID: `${tailId(days)}@google.com`,
      summary: 'Hike',
      ...fields,
    },
    at(days, minutes),
  )
const endedAt = (days: number, master = walk): GoogleEvent => ({
  ...master,
  etag: `"ended-${days}"`,
  recurrence: [`RRULE:FREQ=DAILY;UNTIL=${compact(new Date(at(days).getTime() - 1000))}Z`],
})
const titled = async (title: string): Promise<string> =>
  (await standing()).series.find((row) => row.title === title)!.id

describe('two series that start together', () => {
  it('are refused, one from Google or not, and nothing is written', async () => {
    const twin = await createSeriesFor(OWNER, {
      title: 'Twin',
      freq: 'weekly',
      weekdays: [1],
      startMinutes: 6 * HOUR,
      durationMin: 30,
      timeZone: 'UTC',
    })
    if (!('data' in twin)) throw new Error('the series was not created')
    const [before, links] = [await standing(), await linksNow()]
    const error = expect.stringMatching(
      /^“(Walk|Twin)” and “(Walk|Twin)” both start at the same time on Monday\.$/,
    )

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [google, twin.data.id] })
    expect(preview).toMatchObject({ data: { refusals: [error] } })
    expect(
      await mergeSeriesFor(OWNER, { seriesIds: [google, twin.data.id], title: 'Moving' }),
    ).toEqual({ error })

    expect(await standing()).toEqual(before)
    expect(await linksNow()).toEqual(links)
    expect(await db.select().from(seriesMerges)).toEqual([])
  })
})

describe('a series from Google that has nothing left to make', () => {
  it('is kept aside, so nothing stands twice beside the part Google split off', async () => {
    await sync([endedAt(10), cancelled, moved, tail(10)])
    const before = await shape()
    const planned = await upcomingOf(google)
    const { seriesId, mergeId } = await merge(google, own)

    expect((await standing()).series.find(({ id }) => id === seriesId)!.weekdays).toEqual([1])
    const loose = (await standing()).rows.filter((row) => row.seriesId === null)
    expect(loose.map(({ id }) => id).sort()).toEqual(planned.map(({ id }) => id).sort())
    await sweepIn(28)
    const days = await walkDays()
    expect(new Set(days).size).toBe(days.length)

    const made = (await standing()).rows.filter(
      (row) => !before.rows.some(({ id }) => id === row.id),
    )
    for (const row of made) await db.delete(events).where(eq(events.id, row.id))
    expect(await undo(mergeId)).toHaveProperty('data')
    expect((await shape()).rows).toEqual(before.rows)
  })

  it('lends the merged series its rule and end when no other series runs on', async () => {
    await sync([endedAt(10), cancelled, moved])
    await db.update(eventSeries).set({ until: new Date() }).where(eq(eventSeries.id, own))
    await db.delete(events).where(eq(events.seriesId, own))
    const days = await walkDays()
    const { seriesId } = await merge(google, own)
    const made = (await standing()).series.find(({ id }) => id === seriesId)!
    expect(made.until!.getTime()).toBeGreaterThanOrEqual(at(9).getTime())
    expect(made.until!.getTime()).toBeLessThan(at(10).getTime())
    await sweepIn(28)
    expect(await walkDays()).toEqual(days)
  })
})

describe('Restore and the days the person deleted', () => {
  it('changes nothing of a merged series while the merge stands', async () => {
    await deleteDay(3)
    const { mergeId } = await merge(google, own)
    const before = await standing()
    await restore()
    await sync(LISTED)
    expect(await standing()).toEqual(before)

    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(LISTED)
    await generateEvents(OWNER)
    expect(await walkDays()).not.toContain(3)
    await restore()
    await sync(LISTED)
    expect(await walkDays()).toContain(3)
  })

  it('brings the series and its days back once the merged one is gone', async () => {
    const days = await walkDays()
    const { seriesId } = await merge(google, own)
    await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' })
    await restore()
    await sync(LISTED)
    expect(await walkDays()).toEqual(days)

    await deleteDay(3)
    expect(await walkDays()).not.toContain(3)
    await restore()
    await sync(LISTED)
    expect(await walkDays()).toEqual(days)
  })
})

describe('a day deleted while the series is merged', () => {
  it('stays deleted after Undo when the merge moved or caught up its session', async () => {
    const rows = await upcomingOf(google)
    for (const row of rows.filter(({ startAt }) => startAt! > at(20))) {
      await db.delete(events).where(eq(events.id, row.id))
    }
    await db
      .update(eventSeries)
      .set({ generatedThrough: at(20) })
      .where(eq(eventSeries.id, google))
    const { mergeId } = await merge(google, own)
    const days = await walkDays()
    await deleteDay(3)
    await deleteDay(30)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(LISTED)
    await generateEvents(OWNER)
    expect(await walkDays()).toEqual(days.filter((day) => day !== 3 && day !== 30))
  })

  it('comes back after Undo when the merged series made its session itself', async () => {
    const { mergeId } = await merge(google, own)
    const known = await walkDays()
    await sweepIn(7)
    const made = (await walkDays()).find((day) => !known.includes(day) && day > known.at(-1)!)!
    await deleteDay(made)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sweepIn(7)
    expect(await walkDays()).toContain(made)
  })
})

describe('a series from Google that repeats every month', () => {
  const first = at(3).getUTCDate() > 28 ? at(7) : at(3)
  const bills = (fields: Record<string, unknown> = {}): GoogleEvent =>
    item(
      {
        id: 'bills0001',
        iCalUID: 'bills@x',
        summary: 'Bills',
        recurrence: [`RRULE:FREQ=MONTHLY;BYMONTHDAY=${first.getUTCDate()}`],
        ...fields,
      },
      new Date(first.getTime() + 5 * HOUR * 60_000),
    )
  const loose = async () => (await standing()).rows.filter((row) => row.seriesId === null)

  it('is listed under the merged series, which a time change of that leaves alone', async () => {
    await sync([bills()])
    const planned = await upcomingOf(await titled('Bills'))
    expect(planned.length).toBeGreaterThan(0)
    const { seriesId } = await merge(own, await titled('Bills'))
    expect((await loose()).map(({ id }) => id).sort()).toEqual(planned.map(({ id }) => id).sort())
    const listed = await db
      .select({ id: seriesMergeEvents.eventId })
      .from(seriesMergeEvents)
      .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
      .where(and(eq(seriesMerges.targetSeriesId, seriesId), eq(seriesMerges.targetCreated, false)))
    expect(listed.map(({ id }) => id).sort()).toEqual(planned.map(({ id }) => id).sort())

    const before = await loose()
    expect(await updateSeriesFor(OWNER, { id: seriesId, startMinutes: 19 * HOUR })).toHaveProperty(
      'data',
    )
    expect(await loose()).toEqual(before)
  })

  it('stays as planned through every later sync, and Undo gives it back', async () => {
    await sync([bills()])
    const [before, links] = [await shape(), await linksNow()]
    const { mergeId } = await merge(own, await titled('Bills'))
    const merged = await standing()
    const changed = [...LISTED, bills({ summary: 'Rent' })]
    await sync(changed)
    await expireToken()
    await sync(changed)
    expect(await standing()).toEqual(merged)

    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await linksNow()).toEqual(links)
    await sync(changed)
    // A new name remakes the sessions, as it does for any series from Google.
    const starts = (await standing()).rows.filter((row) => row.title === 'Rent')
    expect(starts.map(({ startAt }) => +startAt!).sort()).toEqual(
      before.rows
        .filter((row) => row.title === 'Bills')
        .map(({ startAt }) => +startAt!)
        .sort(),
    )
  })
})
