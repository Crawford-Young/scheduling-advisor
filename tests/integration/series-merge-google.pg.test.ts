import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging a series the Google Calendar import made (cybond-specs#90) against a
// real Postgres: the merge takes it off the import, no later sync brings it
// back, overwrites or doubles it, and Undo puts it back as it was. The real
// sync, merge, sweep and calendar writes run; only the Google read client,
// `next/cache` and `server-only` are mocked. Every title here is invented.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
// A lookup asks for a sync once the answer is out: none of these tests reads one back.
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: vi.fn(),
}))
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
  goals,
  goalSeriesLinks,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { buildContextBlock } from '@/lib/chat/context-builder'
import { buildChatTools } from '@/lib/chat/tools'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { MERGED_ETAG } from '@/lib/google-import'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { addToSeriesFor } from '@/server/core/series-added'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import {
  disconnectImport,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'
import { notImported } from '@/server/google-import/skip-slots'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import { readChangesSince } from '@/server/queries/chat-retry'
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

/**
 * What each event and rule is, without the stamps a merge and its Undo move, and
 * without the mark of a sharing set by hand, which Undo leaves on.
 */
async function shape() {
  const { rows, series } = await standing()
  return {
    rows: rows.map((row) => ({ ...row, updatedAt: null, sharingByHand: null })),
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

async function ownSeries(title = 'Stretch', hour = 20): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [1],
    startMinutes: hour * HOUR,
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
const selected = (on: boolean) => setImportCalendarSelected(OWNER, CAL, on, new Date())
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

  describe('planned past the end of the series beside it', () => {
    const END = 20
    const lines = async () =>
      (await standing()).rows
        .filter((row) => row.title === 'Bills')
        .map((row) => ({ ...row, updatedAt: null, sharingByHand: null }))
    let ending: string
    let planned: Awaited<ReturnType<typeof lines>>

    beforeEach(async () => {
      await sync([bills()])
      ending = await ownSeries('Read', 19)
      const until = at(END).toISOString()
      expect(await updateSeriesFor(OWNER, { id: ending, until })).toHaveProperty('data')
      planned = await lines()
      expect(planned.some((row) => row.startAt! > at(END + 1))).toBe(true)
    })

    it('leaves the merged series its own end, and no session after it', async () => {
      const own = await upcomingOf(ending)
      const { seriesId } = await merge(ending, await titled('Bills'))
      const merged = (await standing()).series.find((row) => row.id === seriesId)!
      expect(merged.until).toEqual(at(END))
      expect(idsOf(await upcomingOf(seriesId))).toEqual(idsOf(own))
    })

    it('stays through the weekly run and syncs, before that end and after, and comes back on Undo', async () => {
      const source = await titled('Bills')
      const { mergeId } = await merge(ending, source)
      const aside = (await lines()).map(({ id, startAt }) => ({ id, startAt }))
      expect(aside).toEqual(planned.map(({ id, startAt }) => ({ id, startAt })))
      const stillThere = async () =>
        expect((await lines()).map(({ id, startAt }) => ({ id, startAt }))).toEqual(aside)
      for (const days of [0, END + 2]) {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.now() + days * MS_PER_DAY) })
        await generateEvents(OWNER)
        await sync([...LISTED, bills()])
        await expireToken()
        await sync([...LISTED, bills()])
        await generateEvents(OWNER)
        await stillThere()
        vi.useRealTimers()
      }
      expect(await undo(mergeId)).toHaveProperty('data')
      expect(await lines()).toEqual(planned)
    })

    it('comes back on Undo after that end too', async () => {
      const { mergeId } = await merge(ending, await titled('Bills'))
      const left = planned.filter((row) => row.startAt! > at(END + 2))
      vi.useFakeTimers({ toFake: ['Date'], now: at(END + 2) })
      await generateEvents(OWNER)
      await sync([...LISTED, bills()])
      expect(await undo(mergeId)).toHaveProperty('data')
      await sync([...LISTED, bills()])
      const starts = (await lines()).map((row) => +row.startAt!)
      vi.useRealTimers()
      expect(left.every((row) => starts.includes(+row.startAt!))).toBe(true)
      expect(new Set(starts).size).toBe(starts.length)
    })
  })
})

describe('what the preview tells of a series from Google', () => {
  const told = async (...seriesIds: string[]) => {
    const result = await previewSeriesMergeFor(OWNER, { seriesIds })
    if (!('data' in result)) throw new Error(JSON.stringify(result))
    return result.data.notices
  }

  it('names it while a link does, and is about Cy alone once it is merged', async () => {
    const lines = await told(google, own)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^“Walk” came from Google Calendar\. /)
    const other = await ownSeries('Read', 21)
    expect(await told(own, other)).toEqual([])

    const { seriesId, mergeId } = await merge(google, own)
    expect(await told(seriesId, other)).toEqual([lines[2]])
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await told(google, own)).toEqual(lines)
  })
})

describe('merging a series from Google Calendar', () => {
  it('moves its sessions over, lets go of their links and leaves the skipped day empty', async () => {
    const before = [...(await upcomingOf(google)), ...(await upcomingOf(own))]
    const { seriesId } = await merge(google, own)

    const after = await upcomingOf(seriesId)
    expect(after.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort())
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(at(4).getTime())
    expect(starts).not.toContain(at(6).getTime())
    // The moved one still counts as the session of the day it came from.
    const far = after.find((row) => row.startAt!.getTime() === at(6, 2 * HOUR).getTime())
    expect(far).toMatchObject({ title: 'Walk far', movedFromAt: at(6) })

    const links = (await linksNow()).map(({ link }) => link)
    expect(links).toHaveLength(3)
    expect(links.every((link) => link.state === 'detached' && link.etag === MERGED_ETAG)).toBe(true)
    expect(links.every((link) => link.eventId === null)).toBe(true)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('keeps a day cancelled in Google empty when it makes the days a series was behind', async () => {
    const rows = await upcomingOf(google)
    // Own sessions on every day, the cancelled one too.
    await updateSeriesFor(OWNER, { id: own, weekdays: [0, 1, 2, 3, 4, 5, 6] })
    const stretches = (await upcomingOf(own)).map((row) => row.id)
    expect(stretches.length).toBeGreaterThan(28)
    const behind = rows.filter((row) => row.startAt! > at(3))
    for (const row of behind) await db.delete(events).where(eq(events.id, row.id))
    await db
      .update(eventSeries)
      .set({ generatedThrough: at(3) })
      .where(eq(eventSeries.id, google))
    const { seriesId } = await merge(google, own)
    const starts = (await upcomingOf(seriesId))
      .filter((row) => row.startAt!.getUTCHours() === 6)
      .map((row) => row.startAt!.getTime())
    expect(starts).toContain(at(5).getTime())
    expect(starts).not.toContain(at(4).getTime())
    const all = new Set((await upcomingOf(seriesId)).map((row) => row.id))
    expect(stretches.every((id) => all.has(id))).toBe(true)
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('leaves what was checked in, planned by hand or linked to a goal as any merge does', async () => {
    const [checked, planned, reminded] = await upcomingOf(google)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checked!.id,
      seriesId: google,
      occurredAt: checked!.startAt!,
      results: [],
    })
    const details = [{ id: 'b1', kind: 'note', label: 'Bring', text: 'Water' }]
    await db.execute(
      sql`update events set details = ${JSON.stringify(details)}::jsonb where id = ${planned!.id}`,
    )
    await db.update(events).set({ remindMinutesBefore: 15 }).where(eq(events.id, reminded!.id))
    const [goal] = await db
      .insert(goals)
      .values({ userId: OWNER, title: 'Move', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values({ goalId: goal!.id, userId: OWNER, seriesId: google })
    const goalsOf = async () =>
      (await db.select().from(goalSeriesLinks)).map((link) => link.seriesId).sort()
    const before = await shape()

    const { seriesId, mergeId } = await merge(google, own)

    const rows = new Map((await standing()).rows.map((row) => [row.id, row]))
    expect(rows.get(checked!.id)!.seriesId).toBe(google)
    expect(rows.get(planned!.id)).toMatchObject({ seriesId, details })
    expect(rows.get(reminded!.id)).toMatchObject({ seriesId, remindMinutesBefore: 15 })
    expect(await goalsOf()).toEqual([google, seriesId].sort())
    await sync(LISTED)
    expect(new Map((await standing()).rows.map((row) => [row.id, row]))).toEqual(rows)

    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await goalsOf()).toEqual([google])
    expect(await db.select().from(checkIns)).toMatchObject([
      { eventId: checked!.id, seriesId: google },
    ])
    await db.delete(goals).where(eq(goals.id, goal!.id))
  })

  it('lets one of two merges at once through, whole', async () => {
    const other = await ownSeries('Read')
    const results = await Promise.all([
      mergeSeriesFor(OWNER, { seriesIds: [google, own], title: 'One' }),
      mergeSeriesFor(OWNER, { seriesIds: [google, other], title: 'Two' }),
    ])
    expect(results.filter((result) => 'data' in result)).toHaveLength(1)
    const { series } = await standing()
    expect(series.filter((row) => ['One', 'Two'].includes(row.title))).toHaveLength(1)
    expect(await db.select().from(seriesMerges)).toHaveLength(1)
  })

  it('merges two series from Google with each other', async () => {
    const second = item(
      { ...DAILY, id: 'swim0001', summary: 'Swim', iCalUID: 'swim@x' },
      at(-7, 300),
    )
    await sync([second])
    const [swim] = await db.select().from(eventSeries).where(eq(eventSeries.title, 'Swim'))
    await merge(google, swim!.id)
    const before = await standing()
    await expireToken()
    await sync([...LISTED, second])
    expect(await standing()).toEqual(before)
  })
})

const renamed = item({ ...DAILY, summary: 'Hike' })
const later = item({ ...DAILY }, at(-7, 90))
const weekdaysOnly = item({ recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU,TH'] })

describe('every sync after the merge', () => {
  it.each([
    ['nothing changed', LISTED],
    ['the title changed in Google', [renamed, cancelled, moved]],
    ['the time changed in Google', [later, cancelled, moved]],
    ['the rule changed in Google', [weekdaysOnly, cancelled, moved]],
    ['one occurrence moved in Google', [...LISTED, child(9, {}, at(9, 45))]],
    ['one occurrence was cancelled in Google', [...LISTED, child(9, { status: 'cancelled' })]],
    ['the series was deleted in Google', [item({ ...DAILY, status: 'cancelled' })]],
  ])('leaves everything as it is when %s', async (_, listed) => {
    await merge(google, own)
    const before = await standing()
    // A delta, then a full list (an expired token), then the sweep.
    await sync(listed)
    expect(await standing()).toEqual(before)
    await expireToken()
    await sync(listed.filter((event) => event.recurringEventId || event.status !== 'cancelled'))
    expect(await standing()).toEqual(before)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('holds when the calendar is unpicked and picked again', async () => {
    await merge(google, own)
    const before = await standing()
    await selected(false)
    await selected(true)
    await sync([renamed, cancelled, moved])
    expect(await standing()).toEqual(before)
  })

  it.each(['keep', 'remove'] as const)(
    'holds through a disconnect that says %s, and a reconnect',
    async (mode) => {
      await merge(google, own)
      const before = await standing()
      await disconnectImport(OWNER, mode, new Date())
      expect(await standing()).toEqual(before)
      await selected(true)
      await sync(LISTED)
      expect(await standing()).toEqual(before)
    },
  )

  it('holds through Restore while the merged series stands', async () => {
    await merge(google, own)
    const before = await standing()
    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    expect(await standing()).toEqual(before)
  })

  it('calls off a sync that read before the merge', async () => {
    let merged = false
    read.listGoogleEvents.mockImplementation(async () => {
      if (!merged) {
        merged = true
        await merge(google, own)
      }
      return { kind: 'events', events: [renamed, cancelled, moved], nextSyncToken: 'raced' }
    })
    await syncGoogleCalendar(OWNER, CAL, new Date())
    const { rows, series } = await standing()
    expect(series.map((row) => row.title).sort()).toEqual(['Moving', 'Stretch', 'Walk'])
    expect(rows.some((row) => row.title === 'Hike')).toBe(false)
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })
})

const tailChild = (
  days: number,
  on: number,
  fields: Record<string, unknown>,
  start = at(on, 3 * HOUR),
): GoogleEvent =>
  item(
    {
      // Google names the instances of the later part by the first id.
      id: `${MASTER}_${compact(at(on, 3 * HOUR))}Z`,
      recurringEventId: tailId(days),
      iCalUID: `${tailId(days)}@google.com`,
      originalStartTime: googleTime(at(on, 3 * HOUR)),
      ...fields,
    },
    start,
  )

describe('two parts of one series in Google, merged apart', () => {
  const split = [endedAt(5), cancelled, tail(5)]
  let part: string

  beforeEach(async () => {
    await sync(split)
    part = await titled('Hike')
  })

  it('brings the later one back with Restore once its own merge is gone', async () => {
    const days = await walkDays()
    await merge(google, own)
    const apart = await merge(part, await ownSeries('Read', 21))
    await deleteSeriesFor(OWNER, { id: apart.seriesId, mode: 'deleteFuture' })
    await sync(split)
    expect((await walkDays()).filter((day) => day >= 5)).toEqual([])
    // What Google splits off it from here on is no part of what was deleted.
    const again = [endedAt(5), cancelled, endedAt(9, tail(5)), tail(9, { summary: 'Climb' })]
    await sync(again)
    // A series first seen with a later start is planned a few days further.
    const upTo = async () => (await walkDays()).filter((day) => day <= Math.max(...days))
    expect((await upTo()).filter((day) => day >= 5)).toEqual(days.filter((day) => day >= 9))
    await restore()
    await sync(again)
    expect(await upTo()).toEqual(days)
  })

  it('brings the later one back with the calendar, the merge of the first one gone', async () => {
    const days = (await walkDays()).filter((day) => day >= 5)
    const first = await merge(google, own)
    // What a disconnect leaves of the part no merge holds: no link.
    await db
      .delete(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.seriesId, part)))
    await deleteSeriesFor(OWNER, { id: part, mode: 'deleteFuture' })
    await deleteSeriesFor(OWNER, { id: first.seriesId, mode: 'deleteFuture' })
    await expireToken()
    await sync(split)
    expect((await walkDays()).filter((day) => day >= 5)).toEqual(days)
  })

  it('still holds what Google splits off the later one', async () => {
    await merge(google, own)
    await merge(part, await ownSeries('Read', 21))
    const before = await standing()
    await sync([endedAt(5), cancelled, endedAt(9, tail(5)), tail(9, { summary: 'Climb' })])
    expect(await standing()).toEqual(before)
  })

  it.each([
    ['the later one', 8, () => google, [endedAt(5), endedAt(7, tail(5)), tail(7)]],
    ['the first one', 3, () => part, [endedAt(2), tail(2), endedAt(5, tail(2)), tail(5)]],
  ])('keeps a day Restore gave %s, through Undo and a split', async (_, day, merged, next) => {
    await deleteDay(day)
    const { mergeId } = await merge(merged(), own)
    await restore()
    await sync(split)
    expect(await walkDays()).toContain(day)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(split)
    await sync(next)
    expect(await walkDays()).toContain(day)
  })

  it('keeps the days deleted of the merged one itself', async () => {
    await deleteDay(3)
    const { mergeId } = await merge(google, own)
    await restore()
    await sync(split)
    await undo(mergeId)
    await sync(split)
    await generateEvents(OWNER)
    expect(await walkDays()).not.toContain(3)
  })
})

describe('"this and following" in Google after the merge', () => {
  const split = [endedAt(5), cancelled, tail(5, {}, 3 * HOUR)]

  it.each([
    ['the later part', split],
    [
      'a later part of the later part',
      [endedAt(5), endedAt(9, tail(5, {}, 3 * HOUR)), tail(9, {}, 3 * HOUR)],
    ],
    ['a later part named after both', [tail(9, { id: `${tailId(5)}_R${compact(at(9))}` })]],
    ['a later part of all-day dates', [tail(5, { id: `${MASTER}_R20990101` })]],
    ['a changed occurrence of it', [tailChild(5, 8, { summary: 'Far' }, at(8, 5 * HOUR))]],
    ['a cancelled occurrence of it', [...split, tailChild(5, 8, { status: 'cancelled' })]],
  ])('holds %s, on a delta and on a full list', async (_, listed) => {
    await merge(google, own)
    const before = await standing()
    await sync(listed)
    expect(await standing()).toEqual(before)
    await expireToken()
    await sync(listed)
    expect(await standing()).toEqual(before)
  })

  it.each([
    ['deleteFuture', 'delete'],
    ['deleteFuture', 'keep'],
    ['keep', 'keep'],
    ['keep', 'delete'],
  ] as const)(
    'lets it in at once when the merged series was deleted (%s, added: %s)',
    async (mode, added) => {
      const { seriesId } = await merge(google, own)
      expect(await deleteSeriesFor(OWNER, { id: seriesId, mode, added })).toHaveProperty('data')
      await sync(split)
      const hikes = async () =>
        (await upcomingOf(await titled('Hike'))).map((row) => +row.startAt!).sort()
      const days = await hikes()
      expect(days[0]).toBe(+at(5, 3 * HOUR))
      await expireToken()
      await sync(split)
      expect(await hikes()).toEqual(days)
    },
  )

  it('lets it in when the merged series was merged on and that one deleted', async () => {
    const { seriesId } = await merge(google, own)
    const outer = await merge(seriesId, await ownSeries('Read', 21))
    const before = await standing()
    await sync(split)
    expect(await standing()).toEqual(before)
    await deleteSeriesFor(OWNER, { id: outer.seriesId, mode: 'deleteFuture' })
    await sync(split)
    expect((await standing()).series.map((row) => row.title)).toContain('Hike')
  })

  it('follows it after Undo as if no merge had been', async () => {
    const { mergeId } = await merge(google, own)
    await sync(split)
    await undo(mergeId)
    await sync(split)
    const titles = (await standing()).series.map((row) => row.title).sort()
    expect(titles).toEqual(['Hike', 'Stretch', 'Walk'])
    const after = (await standing()).rows.filter((row) => row.startAt! > at(5))
    expect(after.some((row) => row.title === 'Hike')).toBe(true)
    expect(after.filter((row) => row.title === 'Walk')).toEqual([])
    const starts = (await standing()).rows.map((row) => `${row.title}${row.startAt!.getTime()}`)
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('follows it in a series that is not merged', async () => {
    await sync(split)
    expect((await standing()).series.map((row) => row.title)).toContain('Hike')
  })

  it('goes by the part it was cut from when only another part is merged', async () => {
    await sync(split)
    await merge(google, own)
    await sync([tail(9, { summary: 'Climb' })])
    expect((await standing()).series.map((row) => row.title)).toContain('Climb')
  })
})

describe('deleting a merged series, read as Google lists changes', () => {
  /** Every item at Google, and the order they changed in. */
  let items: Map<string, GoogleEvent>
  let changes: string[]
  let asked: (string | null)[]
  const change = (...changed: readonly GoogleEvent[]): void => {
    for (const one of changed) {
      items.set(one.id!, one)
      changes.push(one.id!)
    }
  }
  /** One sync that gets everything without a token, and with one only what changed since. */
  async function poll(): Promise<void> {
    read.listGoogleEvents.mockImplementation(
      async (_: string, { syncToken }: { syncToken: string | null }) => {
        asked.push(syncToken)
        const ids = syncToken === null ? items.keys() : changes.slice(Number(syncToken))
        return {
          kind: 'events',
          events: [...new Set(ids)].map((id) => items.get(id)!),
          nextSyncToken: String(changes.length),
        }
      },
    )
    const outcome = await syncGoogleCalendar(OWNER, CAL, new Date())
    expect(JSON.stringify(outcome)).not.toMatch(/error|failed/i)
  }
  const remove = async (
    id: string,
    mode: 'keep' | 'deleteFuture' = 'deleteFuture',
    added: 'keep' | 'delete' = 'keep',
  ) => expect(await deleteSeriesFor(OWNER, { id, mode, added })).toHaveProperty('data')
  const titles = async () => (await standing()).series.map((row) => row.title)
  const split = (minutes = 0): void => change(endedAt(5), tail(5, {}, minutes))
  /** Each calendar's token, and its lease. */
  const tokens = async () =>
    Object.fromEntries(
      (
        await db.select().from(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
      ).map((row) => [row.calendarId, row.syncToken]),
    )
  const climb = item(
    { ...DAILY, id: 'climb001', iCalUID: 'climb001@google.com', summary: 'Climb' },
    at(1, HOUR),
  )
  /** One of the person's own on day 9, listed under the merged series. */
  async function addEvent(seriesId: string): Promise<void> {
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Race',
        startAt: at(9, 9 * HOUR),
        endAt: at(9, 10 * HOUR),
      })
      .returning({ id: events.id })
    expect(await addToSeriesFor(OWNER, { seriesId, eventIds: [row!.id] })).toHaveProperty('data')
  }

  beforeEach(async () => {
    items = new Map()
    changes = []
    asked = []
    change(...LISTED, climb)
    await expireToken()
    await poll()
    await db.insert(googleImportCalendars).values({
      userId: OWNER,
      calendarId: 'other@example.com',
      summary: 'Other',
      timeZone: 'UTC',
      accessRole: 'owner',
      selected: true,
      syncToken: 'other',
    })
  })

  const MODES = [
    ['deleteFuture', 'none'],
    ['keep', 'none'],
    ['deleteFuture', 'keep'],
    ['deleteFuture', 'delete'],
    ['keep', 'keep'],
    ['keep', 'delete'],
  ] as const

  it.each(MODES)(
    'brings in what Google split off before it, at the next sync (%s, added events: %s)',
    async (mode, added) => {
      const { seriesId } = await merge(google, own)
      if (added !== 'none') await addEvent(seriesId)
      split(3 * HOUR)
      await poll()
      expect(await titles()).not.toContain('Hike')
      await remove(seriesId, mode, added === 'none' ? 'keep' : added)
      await poll()
      const hikes = async () =>
        (await upcomingOf(await titled('Hike'))).map((row) => +row.startAt!).sort()
      const days = await hikes()
      expect(days[0]).toBe(+at(5, 3 * HOUR))
      await poll()
      expect(await hikes()).toEqual(days)
      // One full list, and changes again after it.
      expect(asked.slice(-2)).toEqual([null, String(changes.length)])
      expect(await tokens()).toMatchObject({ 'other@example.com': 'other' })
    },
  )

  it.each(MODES)('does so for a merge of a merge (%s, added events: %s)', async (mode, added) => {
    const inner = await merge(google, own)
    const { seriesId } = await merge(inner.seriesId, await ownSeries('Read', 21))
    if (added !== 'none') await addEvent(seriesId)
    split(3 * HOUR)
    await poll()
    expect(await titles()).not.toContain('Hike')
    await remove(seriesId, mode, added === 'none' ? 'keep' : added)
    await poll()
    expect(await upcomingOf(await titled('Hike'))).not.toEqual([])
  })

  it('leaves every token when nothing in the merge came from Google', async () => {
    const before = await tokens()
    const { seriesId } = await merge(own, await ownSeries('Read', 21))
    await addEvent(seriesId)
    await remove(seriesId)
    expect(await tokens()).toEqual(before)
  })

  it('leaves every token for a series that was never merged, own or imported', async () => {
    const before = await tokens()
    await remove(own)
    await remove(await titled('Climb'), 'keep')
    await remove(google)
    expect(await tokens()).toEqual(before)
  })

  it('leaves every token when the merged series is fixed and so not deleted', async () => {
    const { seriesId } = await merge(google, own)
    await db.update(eventSeries).set({ fixed: true }).where(eq(eventSeries.id, seriesId))
    const before = await tokens()
    expect(
      await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' }, { unlessFixed: true }),
    ).toHaveProperty('error')
    expect(await tokens()).toEqual(before)
  })

  it('leaves another person’s calendar of the same name alone', async () => {
    const other = '90000000-0000-4000-8000-000000000091'
    await db.insert(users).values({ id: other, email: 'pg-91@example.test', name: 'Other' })
    await db.insert(googleImportCalendars).values({
      userId: other,
      calendarId: CAL,
      summary: 'Same name',
      accessRole: 'reader',
      selected: true,
      syncToken: 'theirs',
    })
    const { seriesId } = await merge(google, own)
    await remove(seriesId)
    const [theirs] = await db
      .select()
      .from(googleImportCalendars)
      .where(eq(googleImportCalendars.userId, other))
    await db.delete(users).where(eq(users.id, other))
    expect(theirs!.syncToken).toBe('theirs')
    expect(await tokens()).toMatchObject({ [CAL]: null })
  })

  it('calls off a sync that read before the delete, so the next one lists in full', async () => {
    const { seriesId } = await merge(google, own)
    split(3 * HOUR)
    read.listGoogleEvents.mockImplementationOnce(async () => {
      await remove(seriesId)
      return { kind: 'events', events: [endedAt(5)], nextSyncToken: 'raced' }
    })
    expect(await syncGoogleCalendar(OWNER, CAL, new Date())).toEqual({ kind: 'lost-lease' })
    expect(await tokens()).toMatchObject({ [CAL]: null })
    await poll()
    expect(await titles()).toContain('Hike')
  })

  it.each([
    ['with a split', true],
    ['without one', false],
  ])('brings back nothing the person deleted, %s', async (_, parted) => {
    await remove(await titled('Climb'))
    await deleteDay(2)
    await deleteDay(9)
    await poll()
    const { seriesId } = await merge(google, own)
    await deleteDay(3)
    await deleteDay(8)
    if (parted) split()
    await poll()
    await remove(seriesId)
    const left = (await standing()).rows.map((row) => row.id)
    await poll()
    expect(asked.at(-1)).toBeNull()
    await poll()
    await generateEvents(OWNER)
    const came = (await standing()).rows.filter((row) => !left.includes(row.id))
    expect(new Set(came.map((row) => row.title))).toEqual(new Set(parted ? ['Hike'] : []))
    const days = await walkDays()
    expect(days).toEqual(
      parted
        ? Array.from({ length: days.at(-1)! - 4 }, (_, i) => i + 5).filter(
            (day) => day !== 8 && day !== 9,
          )
        : [],
    )
  })

  it('brings back no day deleted when the sessions are kept', async () => {
    await deleteDay(9)
    const { seriesId } = await merge(google, own)
    await deleteDay(8)
    split()
    await poll()
    const before = await walkDays()
    await remove(seriesId, 'keep')
    await poll()
    await poll()
    await generateEvents(OWNER)
    const days = await walkDays()
    expect(days.filter((day) => day === 8 || day === 9)).toEqual([])
    // Nothing is missing. The days kept stand twice from the split on, and day 6,
    // which the merged series holds at the time Google had moved it to, once.
    expect(days).toEqual(expect.arrayContaining(before))
    expect(days.filter((day) => day === 6)).toHaveLength(1)
    expect(days.filter((day) => day === 7)).toHaveLength(2)
  })
})

describe('Undo', () => {
  it('gives each series, session and link back as it was', async () => {
    const [before, links] = [await shape(), await linksNow()]
    const { mergeId } = await merge(google, own)
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await linksNow()).toEqual(links)

    await sync(LISTED)
    expect(await shape()).toEqual(before)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('lets the next sync write what a sync in between passed over', async () => {
    const { mergeId } = await merge(google, own)
    const listed = [renamed, cancelled, moved, child(9, { status: 'cancelled' })]
    await sync(listed)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(listed)

    const rows = await upcomingOf(google)
    expect(new Set(rows.map((row) => row.title))).toEqual(new Set(['Hike', 'Walk far']))
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(at(9).getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('follows a deletion in Google again', async () => {
    const { mergeId } = await merge(google, own)
    await undo(mergeId)
    await sync([item({ ...DAILY, status: 'cancelled' })])
    expect(await upcomingOf(google)).toEqual([])
  })

  it('leaves it known but not followed when the calendar was unpicked meanwhile', async () => {
    const { mergeId } = await merge(google, own)
    await selected(false)
    expect(await undo(mergeId)).toHaveProperty('data')
    const before = await standing()
    await selected(true)
    await sync([renamed, cancelled, moved])
    expect(await standing()).toEqual(before)
  })
})

describe('what the merge never does', () => {
  it('sends nothing to Google, in the merge, a later sync or Undo', async () => {
    const sent = vi.spyOn(globalThis, 'fetch')
    const { mergeId } = await merge(google, own)
    await sync(LISTED)
    await undo(mergeId)
    const hosts = sent.mock.calls.map(([target]) =>
      String(target instanceof Request ? target.url : target),
    )
    sent.mockRestore()
    expect(hosts.filter((host) => host.includes('google'))).toEqual([])
  })

  it('leaves a merged series the person deleted deleted, until Restore', async () => {
    const { seriesId } = await merge(google, own)
    expect(await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' })).toHaveProperty(
      'data',
    )
    await expireToken()
    await sync(LISTED)
    expect((await standing()).rows.filter((row) => row.startAt! > new Date())).toEqual([])

    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    expect((await standing()).rows.some((row) => row.startAt! > new Date())).toBe(true)
  })
})

describe('Restore through a chain of merges', () => {
  const deleted = async (id: string): Promise<void> => {
    expect(await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' })).toHaveProperty('data')
  }
  const upcomingWalks = async () =>
    (await standing()).rows.filter((row) => row.title === 'Walk' && row.startAt! > new Date())
  const restored = async () => {
    await restoreImport(OWNER, CAL, new Date())
    await sync(LISTED)
    return upcomingWalks()
  }
  /** Google and a series in one, that in another, and so on. */
  async function chain(levels: number) {
    const made = [await merge(google, own)]
    for (let level = 1; level < levels; level += 1) {
      made.push(
        await merge(made[level - 1]!.seriesId, await ownSeries(`Other ${level}`, 20 - level)),
      )
    }
    return made
  }

  it.each([2, 3])(
    'brings the series back once the last of %i merges is deleted',
    async (levels) => {
      const made = await chain(levels)
      await deleted(made.at(-1)!.seriesId)
      expect(await upcomingWalks()).toEqual([])
      expect((await restored()).length).toBeGreaterThan(0)
    },
  )

  it.each([2, 3])(
    'leaves everything as it is while the last of %i merges stands',
    async (levels) => {
      await chain(levels)
      const before = await standing()
      await restored()
      expect(await standing()).toEqual(before)
    },
  )

  it('leaves the merge an undone one gave back', async () => {
    const made = await chain(3)
    await undo(made[2]!.mergeId)
    await undo(made[1]!.mergeId)
    const before = await standing()
    await restored()
    expect(await standing()).toEqual(before)
  })

  it('goes past an undone merge in the middle', async () => {
    const [first, second] = await chain(2)
    await undo(second!.mergeId)
    const again = await merge(first!.seriesId, await ownSeries('Later', 21))
    const before = await standing()
    await restored()
    expect(await standing()).toEqual(before)
    await deleted(again.seriesId)
    expect((await restored()).length).toBeGreaterThan(0)
  })
})

describe('which later part goes by a merge', () => {
  /** Whether the series `id` is on the calendar after a sync that lists it. */
  const comesIn = async (id: string, iCalUID: string): Promise<boolean> => {
    await sync([walk, item({ ...DAILY, id, iCalUID, summary: 'Later' }, at(1, 30))])
    return (await standing()).series.some(({ title }) => title === 'Later')
  }

  it('is told by the id Google gives it, never by its iCalUID', async () => {
    await merge(google, own)
    expect(await comesIn('other0001', `${MASTER}_R20990101@google.com`)).toBe(true)
  })

  it('is no other series whose iCalUID looks like a part of the merged one', async () => {
    await sync([item({ ...DAILY, id: 'class0001', iCalUID: 'class_R10000001@vendor.example' })])
    const classId = (
      await db
        .select({ id: googleEventLinks.seriesId })
        .from(googleEventLinks)
        .where(eq(googleEventLinks.googleEventId, 'class0001'))
    )[0]!.id!
    await merge(classId, own)
    expect(await comesIn('class0002', 'class_R10000002@vendor.example')).toBe(true)
  })

  it('still is the one with the id of the merged series', async () => {
    await merge(google, own)
    expect(await comesIn(`${MASTER}_R20990101`, 'any@vendor.example')).toBe(false)
  })
})

/** The ids of the sessions Cy is given unasked: neither they nor their series came from an import. */
const shownToCy = async (): Promise<string[]> =>
  (
    await db
      .select({ id: events.id })
      .from(events)
      .leftJoin(eventSeries, eq(eventSeries.id, events.seriesId))
      .where(and(eq(events.userId, OWNER), notImported()))
      .orderBy(asc(events.id))
  ).map((row) => row.id)
const idsOf = (rows: readonly { readonly id: string }[]): string[] =>
  rows.map((row) => row.id).sort()

describe('a split in Google, with the calendar unpicked or cut before the merge', () => {
  const split = [endedAt(5), cancelled, tail(5)]
  const doubled = (days: readonly number[]) => days.filter((day, i) => days.indexOf(day) !== i)

  it('stays out through an unpick and a pick, and comes in once after Undo', async () => {
    const { mergeId } = await merge(google, own)
    const before = await standing()
    await sync(split)
    await selected(false)
    await selected(true)
    await sync(split)
    expect(await standing()).toEqual(before)

    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(split)
    await generateEvents(OWNER)
    const { rows } = await standing()
    const hikes = rows.filter((row) => row.title === 'Hike')
    expect(hikes.length).toBeGreaterThan(0)
    expect(hikes.every((row) => row.startAt! >= at(5))).toBe(true)
    const days = await walkDays()
    expect(doubled(days)).toEqual([])
    // The skipped day 4 is the only one missing.
    expect(days).toEqual(
      Array.from({ length: days.at(-1)! - days[0]! + 1 }, (_, i) => days[0]! + i).filter(
        (day) => day !== 4,
      ),
    )
  })

  it('leaves a later part with a link of its own followed', async () => {
    await sync(split)
    const part = await titled('Hike')
    const days = await walkDays()
    await merge(google, own)
    await sync([endedAt(5), cancelled, tail(5, { summary: 'Climb' })])
    expect((await standing()).series.find((row) => row.id === part)!.title).toBe('Climb')
    expect(await walkDays()).toEqual(days)
    await sync([tail(5, { status: 'cancelled' })])
    expect(await upcomingOf(part)).toEqual([])
  })
})

describe('Undo after something else happened', () => {
  const stateOf = async () => (await linksNow()).map(({ link }) => link.state)

  it.each(['keep', 'remove'] as const)(
    'follows nothing again after a disconnect that says %s',
    async (mode) => {
      const before = await shape()
      const { mergeId } = await merge(google, own)
      await disconnectImport(OWNER, mode, new Date())
      expect(await undo(mergeId)).toHaveProperty('data')
      expect(await stateOf()).not.toContain('active')
      const after = await shape()
      expect(after.rows.map(({ id, startAt, seriesId }) => ({ id, startAt, seriesId }))).toEqual(
        before.rows.map(({ id, startAt, seriesId }) => ({ id, startAt, seriesId })),
      )

      // Not by a sync after a new connection either.
      await selected(true)
      const standingNow = await standing()
      await sync([renamed, cancelled, moved])
      expect(await stateOf()).not.toContain('active')
      expect(await standing()).toEqual(standingNow)
    },
  )

  it('takes a new time from Google once, nothing lost and nothing twice', async () => {
    const days = await walkDays()
    const { mergeId } = await merge(google, own)
    const listed = [later, cancelled, moved]
    await sync(listed)
    expect(await undo(mergeId)).toHaveProperty('data')
    await sync(listed)
    await generateEvents(OWNER)
    expect(await walkDays()).toEqual([])
    // Each day once at the new time, the one moved by itself where it was.
    const starts = new Set((await upcomingOf(google)).map((row) => +row.startAt!))
    // The last day's new time may lie past what is planned yet.
    for (const day of days.slice(0, -1)) expect(starts).toContain(+at(day, 90))
    expect(starts).toContain(+at(6, 2 * HOUR))
    expect(starts.size).toBe((await upcomingOf(google)).length)
  })

  it('gives everything back when a merge of a merge is undone in order', async () => {
    const other = await ownSeries('Other', 21)
    const [before, links] = [await shape(), await linksNow()]
    const inner = await merge(google, own)
    const outer = await merge(inner.seriesId, other)
    await sync([renamed, cancelled, moved])
    expect(await undo(outer.mergeId)).toHaveProperty('data')
    expect(await undo(inner.mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
    expect(await linksNow()).toEqual(links)
    await sync([renamed, cancelled, moved])
    expect((await upcomingOf(google)).some((row) => row.title === 'Hike')).toBe(true)
  })
})

describe('two series kept aside at one start', () => {
  const first = at(3).getUTCDate() > 28 ? at(7) : at(3)
  const noon = (days = 0) => new Date(first.getTime() + 5 * HOUR * 60_000 + days * MS_PER_DAY)
  const monthly = (id: string, summary: string, fields: Record<string, unknown> = {}) =>
    item(
      {
        id,
        iCalUID: `${id}@x`,
        summary,
        recurrence: [`RRULE:FREQ=MONTHLY;BYMONTHDAY=${first.getUTCDate()}`],
        ...fields,
      },
      noon(),
    )
  const shifted = item(
    {
      id: `bills0001_${compact(noon())}Z`,
      iCalUID: 'bills0001@x',
      recurringEventId: 'bills0001',
      originalStartTime: googleTime(noon()),
      summary: 'Bills',
    },
    noon(1),
  )

  it.each(['keep', 'delete'] as const)(
    'lets the person delete the merged series and %s them',
    async (added) => {
      await sync([monthly('bills0001', 'Bills'), monthly('rent0001', 'Rent')])
      const aside = [
        ...(await upcomingOf(await titled('Bills'))),
        ...(await upcomingOf(await titled('Rent'))),
      ]
      const { seriesId } = await merge(own, await titled('Bills'), await titled('Rent'))
      expect(
        await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture', added }),
      ).toHaveProperty('data')
      const left = new Set((await standing()).rows.map((row) => row.id))
      expect(aside.filter((row) => left.has(row.id))).toHaveLength(
        added === 'keep' ? aside.length : 0,
      )
    },
  )

  it('keeps one moved in Google out of what Cy is given, after the merged series is deleted', async () => {
    await sync([monthly('bills0001', 'Bills'), shifted])
    const aside = idsOf(await upcomingOf(await titled('Bills')))
    const { seriesId } = await merge(own, await titled('Bills'))
    await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture', added: 'keep' })
    const { rows } = await standing()
    expect(aside.every((id) => rows.some((row) => row.id === id))).toBe(true)
    expect((await shownToCy()).filter((id) => aside.includes(id))).toEqual([])
  })
})

describe('what Cy is given of a merged series', () => {
  it('is nothing while merged, and the own sessions again after Undo, with no mark', async () => {
    const before = await shownToCy()
    expect(before).toEqual(idsOf(await upcomingOf(own)))
    const { mergeId } = await merge(google, own)
    expect(await shownToCy()).toEqual([])
    const unmarked = async () =>
      (await standing()).rows.filter((row) => before.includes(row.id) && row.importKeys === null)
    expect(await unmarked()).toHaveLength(before.length)

    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shownToCy()).toEqual(before)
    expect(await unmarked()).toHaveLength(before.length)
    const back = (await standing()).series.find((row) => row.id === own)!
    expect(back).toMatchObject({ importFrom: null, importSkips: null })
  })

  it('leaves it out of the context block and of what a Retry reads as changed, and finds it in both lookups', async () => {
    expect(await updateSeriesFor(OWNER, { id: own, tracked: true })).toHaveProperty('data')
    const asked = new Date()
    const { seriesId } = await merge(google, own)
    const week = (await upcomingOf(seriesId)).filter(({ startAt }) => startAt! < at(7))
    expect(week.map(({ title }) => title)).toEqual(
      expect.arrayContaining(['Stretch', 'Walk', 'Walk far']),
    )

    const refs = createTurnRefs()
    const block = await buildContextBlock(OWNER, 'UTC', refs)
    expect(block).not.toMatch(/Moving|Walk|Stretch/)
    expect(block).toContain('call getWeekSchedule')
    expect(await readChangesSince(OWNER, asked)).toEqual({ events: [], series: [] })

    const tools = buildChatTools(OWNER, 'UTC', Date.now(), refs, {
      legacyConfirm: false,
      confirmed: [],
    })
    const options = { toolCallId: 'call-1', messages: [], context: undefined }
    const asOf = (when: Date): string => when.toISOString().slice(0, 10)
    const seen = await Promise.all(
      [at(0), at(7)].map((when) =>
        tools.getWeekSchedule.execute!({ weekStart: asOf(when) }, options as never),
      ),
    )
    const listed = seen.flatMap((one) => ('events' in one ? one.events : []))
    for (const { id, title } of week) {
      expect(listed).toContainEqual(expect.objectContaining({ id: refs.events.refFor(id), title }))
    }
    expect(seen).toContainEqual(
      expect.objectContaining({ series: [expect.objectContaining({ title: 'Moving' })] }),
    )
    const habits = await tools.getHabits.execute!({}, options as never)
    expect(habits).toEqual([
      expect.objectContaining({ id: refs.series.refFor(seriesId), title: 'Moving' }),
    ])
  })
})

describe('what the sessions of a merged series share', () => {
  const SHARED = { visibility: 'friends', upcomingSharing: 'share' } as const
  const OPEN = { visibility: 'friends', locationVisible: true, descriptionVisible: true } as const
  const HELD = { visibility: 'busy', locationVisible: true, descriptionVisible: false } as const
  const sharedOf = ({ visibility, locationVisible, descriptionVisible }: Shared): Shared => ({
    visibility,
    locationVisible,
    descriptionVisible,
  })
  type Shared = Pick<
    typeof events.$inferSelect,
    'visibility' | 'locationVisible' | 'descriptionVisible'
  >
  /** Gives a series and its sessions one sharing, as a save of the whole series does. */
  async function share(seriesId: string, sharing: Shared): Promise<void> {
    await db.update(eventSeries).set(sharing).where(eq(eventSeries.id, seriesId))
    await db
      .update(events)
      .set({ ...sharing, sharingByHand: false })
      .where(eq(events.seriesId, seriesId))
  }
  const rowOf = async (id: string) => (await standing()).rows.find((row) => row.id === id)!
  const seriesOf = async (id: string) => (await standing()).series.find((row) => row.id === id)!
  const open = async (id: string): Promise<void> => {
    expect(await updateSeriesFor(OWNER, { id, ...SHARED })).toHaveProperty('data')
  }
  /** The session Google moved, marked private there. */
  let far: string

  beforeEach(async () => {
    far = (await standing()).rows.find(({ title }) => title === 'Walk far')!.id
    await share(google, OPEN)
    await share(own, OPEN)
  })

  it.each([
    ['the one from Google', true],
    ['the own one', false],
  ])('is no more than the stricter series, %s, in the week and the weekly run', async (_, held) => {
    await share(held ? google : own, HELD)
    const before = await shape()
    const { seriesId, mergeId } = await merge(google, own)
    expect(sharedOf(await seriesOf(seriesId))).toEqual(HELD)
    const made = (await upcomingOf(seriesId)).length
    await sync([renamed, cancelled, moved])
    await sweepIn(21)
    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(made)
    expect(rows.map(sharedOf)).toEqual(rows.map(() => HELD))

    await db
      .delete(events)
      .where(
        and(eq(events.seriesId, seriesId), sql`${events.startAt} > now() + interval '56 days'`),
      )
    expect(await undo(mergeId)).toHaveProperty('data')
    const after = await shape()
    expect(after.series.map(sharedOf)).toEqual(before.series.map(sharedOf))
    const levels = new Map(before.rows.map((row) => [row.id, sharedOf(row)]))
    for (const row of after.rows) {
      const series = before.series.find(({ id }) => id === row.seriesId)!
      expect(sharedOf(row)).toEqual(levels.get(row.id) ?? sharedOf(series))
    }
  })

  it('stays private for one marked so in Google, however the merged series is opened', async () => {
    await share(google, HELD)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, far))
    const first = await merge(google, own)
    const marked = (await upcomingOf(first.seriesId)).filter((row) => row.sharingByHand)
    expect(marked.map(({ id }) => id)).toEqual([far])
    await open(first.seriesId)
    expect((await rowOf(far)).visibility).toBe('private')
    const others = (await upcomingOf(first.seriesId)).filter(({ id }) => id !== far)
    expect(new Set(others.map(({ visibility }) => visibility))).toEqual(new Set(['friends']))

    const second = await merge(first.seriesId, await ownSeries('Other', 21))
    await open(second.seriesId)
    expect((await rowOf(far)).visibility).toBe('private')
    await sweepIn(7)
    expect((await rowOf(far)).visibility).toBe('private')
  })

  it('hands that on when a save makes the sessions again', async () => {
    await share(google, HELD)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, far))
    const { seriesId } = await merge(google, own)
    const { durationMin } = await seriesOf(seriesId)
    const save = { id: seriesId, durationMin: durationMin + 5, ...SHARED }
    expect(await updateSeriesFor(OWNER, save)).toHaveProperty('data')
    const thatDay = (await upcomingOf(seriesId)).filter(
      ({ startAt }) => startAt! >= at(6, -6 * HOUR) && startAt! < at(6, 10 * HOUR),
    )
    expect(thatDay.map(({ visibility }) => visibility)).toContain('private')
    expect(thatDay.map(({ visibility }) => visibility)).not.toContain('friends')
  })

  it('is private again after Undo, and keeps its mark, for one opened by hand meanwhile', async () => {
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, far))
    const { mergeId } = await merge(google, own)
    await updateEventFor(OWNER, { id: far, visibility: 'friends' })
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await rowOf(far)).toMatchObject({ visibility: 'private', sharingByHand: true })
    await sync(LISTED)
    await open(google)
    expect((await rowOf(far)).visibility).toBe('private')
  })

  it('stays stricter after Undo and the next sync for one made so while merged', async () => {
    const [, chosen] = await upcomingOf(google)
    const inner = await merge(google, own)
    const outer = await merge(inner.seriesId, await ownSeries('Other', 21))
    await updateEventFor(OWNER, { id: chosen!.id, visibility: 'private', locationVisible: false })
    const held = { visibility: 'private', locationVisible: false }
    expect(await undo(outer.mergeId)).toHaveProperty('data')
    expect(await rowOf(chosen!.id)).toMatchObject(held)
    expect(await undo(inner.mergeId)).toHaveProperty('data')
    expect(await rowOf(chosen!.id)).toMatchObject({ ...held, seriesId: google })
    // A new name in Google makes the sessions again.
    await sync([renamed, cancelled, moved])
    const again = (await upcomingOf(google)).filter((row) => +row.startAt! === +chosen!.startAt!)
    expect(again).toMatchObject([{ ...held, title: 'Hike' }])
  })

  it('is no more than the stricter for the sessions of a series kept aside', async () => {
    const start = new Date(+at(5) + 5 * HOUR * 60_000)
    const rule = `RRULE:FREQ=MONTHLY;BYMONTHDAY=${Math.min(28, start.getUTCDate())}`
    await sync([item({ id: 'bills0001', summary: 'Bills', recurrence: [rule] }, start)])
    const bills = await titled('Bills')
    await share(bills, OPEN)
    await share(own, HELD)
    const aside = (await upcomingOf(bills)).map(({ id }) => id)
    const before = await shape()
    const { seriesId, mergeId } = await merge(bills, own)
    const listed = async () => (await standing()).rows.filter(({ id }) => aside.includes(id))
    expect(aside.length).toBeGreaterThan(0)
    expect((await listed()).map(sharedOf)).toEqual(aside.map(() => HELD))
    expect(sharedOf(await seriesOf(seriesId))).toEqual(HELD)
    await updateEventFor(OWNER, { id: aside[0]!, visibility: 'private' })
    expect(await undo(mergeId)).toHaveProperty('data')
    const back = before.rows.map((row) =>
      row.id === aside[0] ? { ...row, visibility: 'private', descriptionVisible: false } : row,
    )
    expect(await shape()).toEqual({ ...before, rows: back })
  })

  it('is no more than the strictest of all through a merge of a merge', async () => {
    const other = await ownSeries('Other', 21)
    await share(google, HELD)
    await share(other, { visibility: 'busy', locationVisible: false, descriptionVisible: true })
    const before = await shape()
    const inner = await merge(google, own)
    const outer = await merge(inner.seriesId, other)
    const strictest = { visibility: 'busy', locationVisible: false, descriptionVisible: false }
    expect(sharedOf(await seriesOf(outer.seriesId))).toEqual(strictest)
    const rows = await upcomingOf(outer.seriesId)
    expect(rows.map(sharedOf)).toEqual(rows.map(() => strictest))
    expect(await undo(outer.mergeId)).toHaveProperty('data')
    expect(await undo(inner.mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })
})
