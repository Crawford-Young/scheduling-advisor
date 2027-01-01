import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A Google series' time changed and changed back (cybond-specs#94), against a
// real Postgres. Google may list a moved occurrence of the old time as
// cancelled; that cancellation must not empty its day when the old time
// returns. Only `next/cache`, `server-only` and the Google read client are
// mocked. The stand-in's cancellation is an assumption, not observed of Google.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(async () => []),
  listGoogleEventsByUid: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, eq, gte, lt } from 'drizzle-orm'
import { db } from '@/db'
import { events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { deleteEventFor } from '@/server/core/events'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '94000000-0000-4000-8000-000000000094'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const MS_PER_WEEK = 7 * MS_PER_DAY
const MONDAY = 1
const OLD_HOUR = 9
const NEW_HOUR = 11
const DURATION_MIN = 30
const MOVE_MS = 3 * MS_PER_HOUR
const MASTER_WEEKS_BACK = 4

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-94@example.test', name: 'Owner', username: 'pg_94' })
})

afterEach(() => {
  read.listGoogleEvents.mockReset()
})

/** The Monday `week` weeks after the next one, at `hour` UTC. */
function monday(week: number, hour: number = OLD_HOUR): Date {
  let at = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY + MS_PER_DAY
  while (new Date(at).getUTCDay() !== MONDAY) at += MS_PER_DAY
  return new Date(at + week * MS_PER_WEEK + hour * MS_PER_HOUR)
}

const utc = (at: Date) => ({ dateTime: at.toISOString(), timeZone: 'UTC' })
const span = (at: Date) => ({
  start: utc(at),
  end: utc(new Date(at.getTime() + DURATION_MIN * MS_PER_MINUTE)),
})
const childId = (id: string, slot: Date) =>
  `${id}_${slot.toISOString().replace(/[-:]|\.\d{3}/g, '')}`

function master(id: string, hour: number, etag: string): GoogleEvent {
  return {
    id,
    etag,
    status: 'confirmed',
    summary: 'Gym',
    iCalUID: `${id}@example.test`,
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    ...span(monday(-MASTER_WEEKS_BACK, hour)),
  }
}

function moved(id: string, week: number): GoogleEvent {
  const slot = monday(week)
  return {
    id: childId(id, slot),
    etag: '"o1"',
    status: 'confirmed',
    summary: 'Gym',
    recurringEventId: id,
    originalStartTime: utc(slot),
    ...span(new Date(slot.getTime() + MOVE_MS)),
  }
}

function cancelled(id: string, week: number, etag = '"c1"'): GoogleEvent {
  return {
    id: childId(id, monday(week)),
    etag,
    status: 'cancelled',
    recurringEventId: id,
    originalStartTime: utc(monday(week)),
  }
}

let token = 0
async function sync(calendarId: string, items: GoogleEvent[], full = false): Promise<void> {
  if (full) {
    await db
      .update(googleImportCalendars)
      .set({ syncToken: null })
      .where(eq(googleImportCalendars.calendarId, calendarId))
  }
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: items,
    nextSyncToken: `token-${++token}`,
  })
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({ kind: 'synced' })
}

/** A new calendar holding the weekly series `id`. */
async function imported(id: string): Promise<string> {
  const calendarId = `${id}@example.com`
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  await sync(calendarId, [master(id, OLD_HOUR, '"m1"')])
  return calendarId
}

/** The series of `id`'s rows on the Monday of `week`. */
async function day(id: string, week: number) {
  const [link] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, id)))
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, link!.seriesId!),
        gte(events.startAt, monday(week, 0)),
        lt(events.startAt, new Date(monday(week, 0).getTime() + MS_PER_DAY)),
      ),
    )
  return rows.map((row) => ({ id: row.id, startAt: row.startAt! }))
}

const starts = async (id: string, week: number) => (await day(id, week)).map((row) => row.startAt)

async function deleteDay(id: string, week: number): Promise<void> {
  const [row] = await day(id, week)
  expect(await deleteEventFor(OWNER, { id: row!.id })).toHaveProperty('data')
}

describe('a Google series time changed and changed back (cybond-specs#94)', () => {
  it.each([
    ['by the change list', 'delta', false],
    ['by a full list', 'full', true],
  ])('gives each moved day its session again, %s', async (_label, id, full) => {
    const calendarId = await imported(id)
    await sync(calendarId, [moved(id, 1), moved(id, 2)])
    const changed = [master(id, NEW_HOUR, '"m2"'), cancelled(id, 1), cancelled(id, 2)]
    await sync(calendarId, changed, full)
    expect(await starts(id, 1)).toEqual([monday(1, NEW_HOUR)])

    // A full list that repeats the cancellations changes nothing.
    await sync(calendarId, changed, true)
    const back = master(id, OLD_HOUR, '"m3"')
    await sync(calendarId, [back], full)
    for (const week of [1, 2, 3]) expect(await starts(id, week)).toEqual([monday(week)])

    // Two more syncs, one of them a full list, make no double.
    await sync(calendarId, [])
    await sync(calendarId, [back], true)
    for (const week of [1, 2, 3]) expect(await starts(id, week)).toEqual([monday(week)])
  })

  it('both changes in one sync, the old occurrence unlisted: the day keeps a session', async () => {
    const id = 'onesync'
    const calendarId = await imported(id)
    await sync(calendarId, [moved(id, 1)])
    await sync(calendarId, [master(id, OLD_HOUR, '"m3"')])
    expect(await starts(id, 1)).not.toEqual([])
  })

  it.each([
    ['before it was moved', 'deleted-a', 0],
    ['after it was moved', 'deleted-b', 1],
    ['after the time changed', 'deleted-c', 2],
  ])('a day deleted in Cybond %s stays empty', async (_label, id, when) => {
    const calendarId = await imported(id)
    if (when === 0) await deleteDay(id, 1)
    await sync(calendarId, when === 0 ? [] : [moved(id, 1)])
    if (when === 1) await deleteDay(id, 1)
    await sync(calendarId, [
      master(id, NEW_HOUR, '"m2"'),
      ...(when === 0 ? [] : [cancelled(id, 1)]),
    ])
    if (when === 2) await deleteDay(id, 1)
    await sync(calendarId, [master(id, OLD_HOUR, '"m3"')])
    expect(await starts(id, 1)).toEqual([])
    await sync(calendarId, [master(id, OLD_HOUR, '"m3"')], true)
    expect(await starts(id, 1)).toEqual([])
  })

  it('an occurrence cancelled in Google stays empty, moved first or not', async () => {
    const id = 'gone'
    const calendarId = await imported(id)
    await sync(calendarId, [moved(id, 1)])
    await sync(calendarId, [cancelled(id, 1), cancelled(id, 2)])
    await sync(calendarId, [])
    await sync(calendarId, [master(id, OLD_HOUR, '"m1"'), cancelled(id, 1), cancelled(id, 2)], true)
    expect(await starts(id, 1)).toEqual([])
    expect(await starts(id, 2)).toEqual([])
  })
})
