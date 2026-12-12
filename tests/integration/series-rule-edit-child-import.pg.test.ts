import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A Google change to one instance AFTER a rule edit in Cybond moved the
// imported series' time, against a real Postgres (#570,
// docs/agents/google-import.md). The series is imported by a real full-list
// sync, the person moves it from 09:00 to 10:00 through the core's rule edit
// (`updateSeriesFor`, the web's `updateSeries` path), and Google then cancels
// one week and overrides another. Google's `originalStartTime` still names
// the 09:00 slot; the occurrence it replaces stands at 10:00. Only
// `next/cache`, `server-only` and the Google read client are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { updateSeriesFor } from '@/server/core/series'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '57000000-0000-4000-8000-000000000570'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const DAYS_PER_WEEK = 7
const MONDAY = 1
/** Google's rule: Mondays 09:00 UTC. */
const GOOGLE_START_MINUTES = 9 * 60
/** The rule edit in Cybond: Mondays 10:00 UTC. */
const EDITED_START_MINUTES = 10 * 60
const EDIT_SHIFT_MS = (EDITED_START_MINUTES - GOOGLE_START_MINUTES) * MS_PER_MINUTE
const DURATION_MIN = 30
/** The upcoming week Google changes, counted from the first imported one: clear of today. */
const CHANGED_WEEK = 3
/** Google moved the overridden instance three hours after its slot. */
const GOOGLE_OVERRIDE_MOVE_MS = 3 * MS_PER_HOUR

interface Occurrence {
  readonly id: string
  readonly startAt: Date
}

interface Imported {
  readonly seriesId: string
  /** Google's slot of the week the test changes (09:00 UTC). */
  readonly slot: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-570@example.test', name: 'Owner', username: 'pg_570' })
})

afterEach(() => {
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt! }))
}

/** The series' pending upcoming occurrences (an override's event included) on the UTC day of `slot`. */
async function onDayOf(seriesId: string, slot: Date): Promise<Date[]> {
  const midnight = Math.floor(slot.getTime() / MS_PER_DAY) * MS_PER_DAY
  return (await pendingOf(seriesId))
    .map((row) => row.startAt)
    .filter((at) => at.getTime() >= midnight && at.getTime() < midnight + MS_PER_DAY)
}

/** The first Monday 09:00 UTC at least a day from now: the master's first instance. */
function nextMondaySlot(): Date {
  const midnight = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY
  let at = midnight + MS_PER_DAY + GOOGLE_START_MINUTES * MS_PER_MINUTE
  while (new Date(at).getUTCDay() !== MONDAY) at += MS_PER_DAY
  return new Date(at)
}

function utc(instant: Date): { dateTime: string; timeZone: string } {
  return { dateTime: instant.toISOString(), timeZone: 'UTC' }
}

/** An instant as an iCalendar UTC date-time (`20270101T090000Z`). */
function icalUtc(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/** A full-list first sync of a new calendar holding only `master`; the imported series' id. */
async function importMaster(
  calendarId: string,
  master: GoogleEvent & { readonly id: string },
): Promise<string> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: [master],
    nextSyncToken: `${master.id}-token-1`,
  })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({
    kind: 'synced',
  })
  const [link] = await db
    .select()
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, master.id)))
  expect(link).toMatchObject({ kind: 'series', state: 'active' })
  return link!.seriesId!
}

/** The rule edit as the web's series form sends it, through the core; the offset stays 0. */
async function editStart(seriesId: string, startMinutes: number): Promise<void> {
  const edited = await updateSeriesFor(OWNER, { id: seriesId, startMinutes })
  expect(edited).toHaveProperty('data')
  // A rule edit moves the rule itself; only "All in series" adds to the offset.
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  expect(series).toMatchObject({ startMinutes, importOffsetMin: 0 })
}

/**
 * A weekly Monday 09:00 UTC master, imported by a full-list first sync of its
 * own calendar, then moved to 10:00 by a rule edit in Cybond.
 */
async function importThenEditRule(calendarId: string, master: string): Promise<Imported> {
  const first = nextMondaySlot()
  const seriesId = await importMaster(calendarId, {
    id: master,
    etag: '"m1"',
    status: 'confirmed',
    summary: 'Gym',
    start: utc(first),
    end: utc(new Date(first.getTime() + DURATION_MIN * MS_PER_MINUTE)),
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    iCalUID: `${master}@example.test`,
  })
  const imported = await pendingOf(seriesId)
  const slot = imported[CHANGED_WEEK]!.startAt
  expect(slot).toEqual(new Date(first.getTime() + CHANGED_WEEK * DAYS_PER_WEEK * MS_PER_DAY))

  await editStart(seriesId, EDITED_START_MINUTES)
  // The edit moved that week's occurrence to 10:00, and nothing stands at 09:00.
  expect(await onDayOf(seriesId, slot)).toEqual([new Date(slot.getTime() + EDIT_SHIFT_MS)])
  return { seriesId, slot }
}

/** The incremental sync after the edit, listing one changed instance. */
async function syncChange(calendarId: string, master: string, item: GoogleEvent): Promise<void> {
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: [item],
    nextSyncToken: `${master}-token-2`,
  })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({
    kind: 'synced',
  })
}

async function childLinkOf(googleEventId: string) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, googleEventId)),
    )
  return row
}

describe('a Google change to one instance after a time-changing rule edit (#570)', () => {
  it('a cancellation removes the edited occurrence of that week', async () => {
    const calendarId = 'cancel@example.com'
    const master = 'gym0570c'
    const { seriesId, slot } = await importThenEditRule(calendarId, master)
    const childId = `${master}_${icalUtc(slot)}`

    await syncChange(calendarId, master, {
      id: childId,
      etag: '"c1"',
      status: 'cancelled',
      recurringEventId: master,
      originalStartTime: utc(slot),
    })

    expect(await onDayOf(seriesId, slot)).toEqual([])
    expect(await childLinkOf(childId)).toMatchObject({
      kind: 'cancelled',
      state: 'active',
      seriesId,
      originalStartAt: slot,
    })
  })

  it('an override replaces the edited occurrence of that week', async () => {
    const calendarId = 'override@example.com'
    const master = 'gym0570o'
    const { seriesId, slot } = await importThenEditRule(calendarId, master)
    const childId = `${master}_${icalUtc(slot)}`
    const overrideStart = new Date(slot.getTime() + GOOGLE_OVERRIDE_MOVE_MS)

    await syncChange(calendarId, master, {
      id: childId,
      etag: '"o1"',
      status: 'confirmed',
      summary: 'Gym (late)',
      recurringEventId: master,
      originalStartTime: utc(slot),
      start: utc(overrideStart),
      end: utc(new Date(overrideStart.getTime() + DURATION_MIN * MS_PER_MINUTE)),
    })

    expect(await onDayOf(seriesId, slot)).toEqual([overrideStart])
    expect(await childLinkOf(childId)).toMatchObject({
      kind: 'override',
      state: 'active',
      originalStartAt: slot,
    })
  })
})

// A DST night: a daily New York 01:30 rule edited to 02:30, a time the
// spring-forward night skips. Generation puts that day's occurrence at the
// gap's end, 03:00 EDT, and Google cancels its 01:30 EST slot.
const NEW_YORK = 'America/New_York'
/** Saturday 20 February 2027, noon UTC: the spring-forward day lies under the import's mark. */
const SPRING_IMPORTED_AT = new Date('2027-02-20T12:00:00Z')
/** Monday 22 February 2027 01:30 EST: the master's first instance. */
const SPRING_FIRST = '2027-02-22T01:30:00-05:00'
/** The edit: 02:30, in the hour the spring-forward night skips. */
const SPRING_EDITED_START_MINUTES = 2 * 60 + 30
/** Sunday 14 March 2027 01:30 EST: Google's slot on the spring-forward day. */
const SPRING_SLOT = new Date('2027-03-14T06:30:00Z')
/** The edited 02:30 on that day, resolved at the gap's end: 03:00 EDT. */
const SPRING_EDITED = new Date('2027-03-14T07:00:00Z')
/** 02:30 the days either side, EST then EDT. */
const SPRING_DAY_BEFORE = new Date('2027-03-13T07:30:00Z')
const SPRING_DAY_AFTER = new Date('2027-03-15T06:30:00Z')

describe('a Google cancellation after a rule edit into the spring-forward gap (#570)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("cancels the edited row at the gap's end", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: SPRING_IMPORTED_AT })
    const calendarId = 'spring@example.com'
    const master = 'run0570s'
    const nyc = (dateTime: string) => ({ dateTime, timeZone: NEW_YORK })
    const seriesId = await importMaster(calendarId, {
      id: master,
      etag: '"m1"',
      status: 'confirmed',
      summary: 'Run',
      start: nyc(SPRING_FIRST),
      end: nyc('2027-02-22T02:00:00-05:00'),
      recurrence: ['RRULE:FREQ=DAILY'],
      iCalUID: `${master}@example.test`,
    })
    expect(await onDayOf(seriesId, SPRING_SLOT)).toEqual([SPRING_SLOT])

    await editStart(seriesId, SPRING_EDITED_START_MINUTES)
    expect(await onDayOf(seriesId, SPRING_SLOT)).toEqual([SPRING_EDITED])

    const childId = `${master}_${icalUtc(SPRING_SLOT)}`
    await syncChange(calendarId, master, {
      id: childId,
      etag: '"c1"',
      status: 'cancelled',
      recurringEventId: master,
      originalStartTime: nyc('2027-03-14T01:30:00-05:00'),
    })

    expect(await onDayOf(seriesId, SPRING_SLOT)).toEqual([])
    expect(await onDayOf(seriesId, SPRING_DAY_BEFORE)).toEqual([SPRING_DAY_BEFORE])
    expect(await onDayOf(seriesId, SPRING_DAY_AFTER)).toEqual([SPRING_DAY_AFTER])
    expect(await childLinkOf(childId)).toMatchObject({
      kind: 'cancelled',
      state: 'active',
      seriesId,
      originalStartAt: SPRING_SLOT,
    })
  })
})
