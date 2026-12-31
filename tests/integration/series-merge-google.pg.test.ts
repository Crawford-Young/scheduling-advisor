import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging a series the Google Calendar import made (cybond-specs#90) against a
// real Postgres: the merge takes it off the import, no later sync brings it
// back, overwrites or doubles it, and Undo puts it back as it was. The real
// sync, merge, sweep and calendar writes run; only the Google read client,
// `next/cache` and `server-only` are mocked. Every title here is invented.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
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
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMerges,
  users,
} from '@/db/schema'
import { MERGED_ETAG } from '@/lib/google-import'
import { createSeriesFor, deleteSeriesFor } from '@/server/core/series'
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

const undo = (mergeId: string) => undoSeriesMergeFor(OWNER, { mergeId })
const upcomingOf = async (seriesId: string) =>
  (await standing()).rows.filter((row) => row.seriesId === seriesId && row.startAt! > new Date())
const selected = (on: boolean) => setImportCalendarSelected(OWNER, CAL, on, new Date())
const expireToken = () =>
  db
    .update(googleImportCalendars)
    .set({ syncToken: null })
    .where(eq(googleImportCalendars.userId, OWNER))

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-90@example.test', name: 'Person' })
})

let google: string
let own: string

beforeEach(async () => {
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

describe('merging a series from Google Calendar', () => {
  it('says so first, without holding the merge back', async () => {
    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [google, own] })
    expect(preview).toMatchObject({
      data: {
        refusals: [],
        notices: [
          '“Walk” comes from Google Calendar. After this, Cybond is in charge of it, and later changes in Google no longer reach it.',
        ],
      },
    })
  })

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

describe('sharing', () => {
  it('holds every session to the stricter of the two, and Undo gives each its own back', async () => {
    await db.update(eventSeries).set({ visibility: 'friends' }).where(eq(eventSeries.id, google))
    await db.update(events).set({ visibility: 'friends' }).where(eq(events.seriesId, google))
    await db.update(eventSeries).set({ visibility: 'busy' }).where(eq(eventSeries.id, own))
    await db.update(events).set({ visibility: 'busy' }).where(eq(events.seriesId, own))
    const [first] = await upcomingOf(google)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, first!.id))
    const before = await shape()

    const { seriesId, mergeId } = await merge(google, own)
    const levels = new Map((await upcomingOf(seriesId)).map((row) => [row.id, row.visibility]))
    expect(levels.get(first!.id)).toBe('private')
    expect(new Set(levels.values())).toEqual(new Set(['private', 'busy']))

    await sync([renamed])
    expect((await upcomingOf(seriesId)).every((row) => row.visibility !== 'friends')).toBe(true)
    await undo(mergeId)
    expect(await shape()).toEqual(before)
  })
})
