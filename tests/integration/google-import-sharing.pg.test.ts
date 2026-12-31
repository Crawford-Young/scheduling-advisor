import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A Google change to an imported series rebuilds it: the sync's series clear
// deletes its loose upcoming rows and generation writes them again from the
// series. Run here against a real Postgres, so the clear, generation and the
// batch all run: a session the person made stricter than its series by hand
// (visibility, location, description, a block's Shared switch) stays exactly as
// strict after any kind of Google change, a rebuild puts no second row on a
// kept session's day, and Google's own private or confidential flag wins over
// a looser Cybond level. Only the Google read client, `next/cache` and
// `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { setImportCalendarSelected } from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '77000000-0000-4000-8000-000000001101'
const CAL = 'sharing@example.com'
const MASTER_ID = 'share0001'
const ONE_OFF_ID = 'share0002'
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR

/** The first sync's clock, then the Google change's an hour later. */
const NOW = new Date('2027-01-05T12:00:00Z')
const LATER = new Date('2027-01-05T13:00:00Z')

/** Upcoming 07:00 UTC sessions of the daily series. */
const TIGHTENED_SLOT = new Date('2027-01-07T07:00:00Z')
const SWITCHED_OFF_SLOT = new Date('2027-01-08T07:00:00Z')
const CHECKED_IN_SLOT = new Date('2027-01-09T07:00:00Z')
/** The rule change moves every session an hour later. */
const MOVED_MS = MS_PER_HOUR

const NOTE_ID = 'note-1'
const SHARED_NOTE: DetailBlock[] = [{ id: NOTE_ID, kind: 'note', text: 'Warm up', shared: true }]
const HIDDEN_NOTE: DetailBlock[] = [{ id: NOTE_ID, kind: 'note', text: 'Warm up', shared: false }]

/** Strictest last: a row is looser than another when its level comes earlier. */
const STRICTNESS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

const MASTER: GoogleEvent = {
  id: MASTER_ID,
  etag: '"1"',
  status: 'confirmed',
  summary: 'Run',
  description: 'Easy pace',
  location: 'The park',
  iCalUID: `${MASTER_ID}@google.com`,
  start: { dateTime: '2027-01-01T07:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-01T08:00:00Z', timeZone: 'UTC' },
  recurrence: ['RRULE:FREQ=DAILY'],
}

const ONE_OFF: GoogleEvent = {
  id: ONE_OFF_ID,
  etag: '"1"',
  status: 'confirmed',
  summary: 'Dentist',
  location: 'Main street',
  iCalUID: `${ONE_OFF_ID}@google.com`,
  start: { dateTime: '2027-01-12T15:00:00Z' },
  end: { dateTime: '2027-01-12T16:00:00Z' },
}

function listed(items: readonly GoogleEvent[], nextSyncToken: string) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-1101@example.test', name: 'Owner', username: 'pg_1101' })
})

beforeEach(async () => {
  vi.clearAllMocks()
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

interface Sharing {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: readonly DetailBlock[]
}

const SERIES_SHARING: Sharing = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  details: SHARED_NOTE,
}

async function seriesIdOf(googleEventId: string): Promise<string> {
  const [link] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(
      and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, googleEventId)),
    )
  return link!.seriesId!
}

async function rowAt(seriesId: string, startAt: Date) {
  const [row] = await db
    .select()
    .from(events)
    .where(
      and(eq(events.userId, OWNER), eq(events.seriesId, seriesId), eq(events.startAt, startAt)),
    )
  return row!
}

async function upcomingOf(seriesId: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId), gt(events.startAt, LATER)))
    .orderBy(asc(events.startAt))
}

/**
 * The first sync of the daily master (and a one-off), then the person shares
 * the series and every session of it (public, place and description shown,
 * the note shared) and makes two sessions stricter by hand: one busy with its
 * place hidden, one with its description and note hidden. A third session is
 * private and checked in.
 */
async function importShared() {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER, ONE_OFF], 'token-1'))
  expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
  const seriesId = await seriesIdOf(MASTER_ID)
  await db
    .update(eventSeries)
    .set({ ...SERIES_SHARING, details: [...SHARED_NOTE] })
    .where(eq(eventSeries.id, seriesId))
  await db
    .update(events)
    .set({ ...SERIES_SHARING, details: [...SHARED_NOTE] })
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
  const tightened = await rowAt(seriesId, TIGHTENED_SLOT)
  await db
    .update(events)
    .set({ visibility: 'busy', locationVisible: false })
    .where(eq(events.id, tightened.id))
  const switchedOff = await rowAt(seriesId, SWITCHED_OFF_SLOT)
  await db
    .update(events)
    .set({ descriptionVisible: false, details: [...HIDDEN_NOTE] })
    .where(eq(events.id, switchedOff.id))
  const checkedIn = await rowAt(seriesId, CHECKED_IN_SLOT)
  await db.update(events).set({ visibility: 'private' }).where(eq(events.id, checkedIn.id))
  await db.insert(checkIns).values({
    userId: OWNER,
    eventId: checkedIn.id,
    seriesId,
    occurredAt: CHECKED_IN_SLOT,
    results: [],
  })
  return { seriesId, checkedInId: checkedIn.id }
}

function sharingOf(row: Sharing): Sharing {
  return {
    visibility: row.visibility,
    locationVisible: row.locationVisible,
    descriptionVisible: row.descriptionVisible,
    details: row.details,
  }
}

/** True when `row` shows something `than` does not: a looser level, a field or a block. */
function looser(row: Sharing, than: Sharing): boolean {
  const sharedIds = new Set(than.details.filter((b) => b.shared).map((b) => b.id))
  return (
    STRICTNESS.indexOf(row.visibility) < STRICTNESS.indexOf(than.visibility) ||
    (row.locationVisible && !than.locationVisible) ||
    (row.descriptionVisible && !than.descriptionVisible) ||
    row.details.some((b) => b.shared && !sharedIds.has(b.id))
  )
}

/** The day (UTC, the series' zone) of an instant. */
function dayOf(at: Date): number {
  return Math.floor(at.getTime() / MS_PER_DAY)
}

/** The master after each kind of Google change; each gets a new etag. */
const CHANGES: readonly (readonly [string, GoogleEvent, number])[] = [
  // A guest added or removed: nothing the import reads changes, but the etag does.
  ['an attendee-only change', { ...MASTER, etag: '"2"' }, 0],
  ['a title-only change', { ...MASTER, etag: '"2"', summary: 'Long run' }, 0],
  [
    'a rule change (a new time)',
    {
      ...MASTER,
      etag: '"2"',
      start: { dateTime: '2027-01-01T08:00:00Z', timeZone: 'UTC' },
      end: { dateTime: '2027-01-01T09:00:00Z', timeZone: 'UTC' },
    },
    MOVED_MS,
  ],
]

describe('a Google change never loosens a session the person made stricter', () => {
  it.each(CHANGES)('%s keeps each hand-set session as strict', async (_, changed, shift) => {
    const { seriesId } = await importShared()
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const tightened = await rowAt(seriesId, new Date(TIGHTENED_SLOT.getTime() + shift))
    expect(sharingOf(tightened)).toEqual({
      ...SERIES_SHARING,
      visibility: 'busy',
      locationVisible: false,
    })
    const switchedOff = await rowAt(seriesId, new Date(SWITCHED_OFF_SLOT.getTime() + shift))
    expect(sharingOf(switchedOff)).toEqual({
      ...SERIES_SHARING,
      descriptionVisible: false,
      details: HIDDEN_NOTE,
    })
    // Google's change itself still lands on the strict sessions.
    expect(tightened.title).toBe(changed.summary)
    expect(switchedOff.title).toBe(changed.summary)
  })

  it.each(CHANGES)('%s adds no second row beside a kept session', async (_, changed) => {
    const { seriesId, checkedInId } = await importShared()
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    const days = rows.map((row) => dayOf(row.startAt!))
    expect(new Set(days).size).toBe(days.length)
    // The checked-in private session is the only row on its day.
    expect(rows.filter((row) => dayOf(row.startAt!) === dayOf(CHECKED_IN_SLOT))).toEqual([
      expect.objectContaining({ id: checkedInId, visibility: 'private' }),
    ])
  })

  it.each(CHANGES)(
    '%s leaves no session looser than its series but those set looser by hand',
    async (_, changed) => {
      const { seriesId } = await importShared()
      read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

      const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
      const rows = await upcomingOf(seriesId)
      expect(rows.length).toBeGreaterThan(CHANGES.length)
      expect(rows.filter((row) => looser(row, series!))).toEqual([])
    },
  )
})

describe('a session set by hand stays marked so through a Google change', () => {
  it.each(CHANGES)('%s', async (_, changed, shift) => {
    const { seriesId } = await importShared()
    const mine = and(eq(events.userId, OWNER), eq(events.seriesId, seriesId))
    await db.update(events).set({ sharingByHand: false }).where(mine)
    const marked = await rowAt(seriesId, TIGHTENED_SLOT)
    await db.update(events).set({ sharingByHand: true }).where(eq(events.id, marked.id))
    // One written before the mark, and changed since it was made.
    const unmarked = await rowAt(seriesId, SWITCHED_OFF_SLOT)
    await db
      .update(events)
      .set({ sharingByHand: null, updatedAt: new Date(unmarked.createdAt.getTime() + 1) })
      .where(eq(events.id, unmarked.id))
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const upcoming = await upcomingOf(seriesId)
    expect(upcoming.filter((row) => row.sharingByHand !== false).map((row) => row.startAt)).toEqual(
      [new Date(TIGHTENED_SLOT.getTime() + shift), new Date(SWITCHED_OFF_SLOT.getTime() + shift)],
    )
    expect(upcoming.filter((row) => row.madeBesideMoved === true)).toEqual([])
  })
})

describe("Google's private flag wins over a looser Cybond level", () => {
  it('a master made private makes its series and every rebuilt session private', async () => {
    const { seriesId } = await importShared()
    const changed = { ...MASTER, etag: '"2"', visibility: 'private' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(series!.visibility).toBe('private')
    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(CHANGES.length)
    expect(rows.filter((row) => row.visibility !== 'private')).toEqual([])
  })

  it('a one-off the person shared becomes private when Google marks it confidential', async () => {
    await importShared()
    const [link] = await db
      .select({ eventId: googleEventLinks.eventId })
      .from(googleEventLinks)
      .where(
        and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, ONE_OFF_ID)),
      )
    await db
      .update(events)
      .set({ visibility: 'public', locationVisible: true })
      .where(eq(events.id, link!.eventId!))
    const changed = { ...ONE_OFF, etag: '"2"', visibility: 'confidential' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [row] = await db.select().from(events).where(eq(events.id, link!.eventId!))
    expect(row!.visibility).toBe('private')
  })

  it('a Google default level keeps the Cybond level the person set', async () => {
    await importShared()
    const [link] = await db
      .select({ eventId: googleEventLinks.eventId })
      .from(googleEventLinks)
      .where(
        and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, ONE_OFF_ID)),
      )
    await db.update(events).set({ visibility: 'friends' }).where(eq(events.id, link!.eventId!))
    const changed = { ...ONE_OFF, etag: '"2"', visibility: 'default', summary: 'Dentist, moved' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [row] = await db.select().from(events).where(eq(events.id, link!.eventId!))
    expect(row).toMatchObject({ visibility: 'friends', title: 'Dentist, moved' })
  })
})

const WEEKLY_ID = 'share0003'
/** A weekly Thursday 07:00 UTC master. */
const WEEKLY: GoogleEvent = {
  id: WEEKLY_ID,
  etag: '"1"',
  status: 'confirmed',
  summary: 'Swim',
  location: 'The pool',
  iCalUID: `${WEEKLY_ID}@google.com`,
  start: { dateTime: '2027-01-07T07:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-07T08:00:00Z', timeZone: 'UTC' },
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TH'],
}
/**
 * The same 07:00 Thursdays, now in Los Angeles (15:00 UTC). The stored rows'
 * 07:00 UTC is Wednesday there, so only their stored zone names their day.
 */
const WEEKLY_WEST: GoogleEvent = {
  ...WEEKLY,
  etag: '"2"',
  start: { dateTime: '2027-01-07T07:00:00-08:00', timeZone: 'America/Los_Angeles' },
  end: { dateTime: '2027-01-07T08:00:00-08:00', timeZone: 'America/Los_Angeles' },
}
/** The rule moved from Thursday to Friday, same time and zone. */
const WEEKLY_FRIDAY: GoogleEvent = {
  ...WEEKLY,
  etag: '"2"',
  start: { dateTime: '2027-01-08T07:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-08T08:00:00Z', timeZone: 'UTC' },
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=FR'],
}
const SECOND_THURSDAY = new Date('2027-01-14T07:00:00Z')

/** The first sync of the weekly master, then the person shares the series and every session. */
async function importWeekly(): Promise<string> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed([WEEKLY], 'token-1'))
  expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
  const seriesId = await seriesIdOf(WEEKLY_ID)
  const shared = { visibility: 'public', locationVisible: true } as const
  await db.update(eventSeries).set(shared).where(eq(eventSeries.id, seriesId))
  await db
    .update(events)
    .set(shared)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
  return seriesId
}

/** The person makes every upcoming session of the series private by hand. */
async function hideUpcoming(seriesId: string): Promise<void> {
  await db
    .update(events)
    .set({ visibility: 'private', locationVisible: false })
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId), gt(events.startAt, LATER)))
}

/** The UTC calendar date of an instant. */
function utcDate(at: Date): string {
  return at.toISOString().slice(0, 10)
}

describe('a zone or weekday change keeps the sessions the person made stricter', () => {
  it('a Google zone change keeps only the hand-hidden session hidden', async () => {
    const seriesId = await importWeekly()
    const hidden = await rowAt(seriesId, SECOND_THURSDAY)
    await db
      .update(events)
      .set({ visibility: 'private', locationVisible: false })
      .where(eq(events.id, hidden.id))
    read.listGoogleEvents.mockResolvedValueOnce(listed([WEEKLY_WEST], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(1)
    // Every session moved to the new zone's 07:00, and only that day's stayed hidden.
    expect(rows.every((row) => row.startAt!.getUTCHours() === 15)).toBe(true)
    expect(
      rows
        .filter((row) => row.visibility !== 'public' || !row.locationVisible)
        .map((row) => [utcDate(row.startAt!), row.visibility, row.locationVisible]),
    ).toEqual([[utcDate(SECOND_THURSDAY), 'private', false]])
  })

  it('a Google zone change west adds no second row beside a checked-in session', async () => {
    const seriesId = await importWeekly()
    const kept = await rowAt(seriesId, SECOND_THURSDAY)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, kept.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: kept.id,
      seriesId,
      occurredAt: SECOND_THURSDAY,
      results: [],
    })
    read.listGoogleEvents.mockResolvedValueOnce(listed([WEEKLY_WEST], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.filter((row) => utcDate(row.startAt!) === utcDate(SECOND_THURSDAY))).toEqual([
      expect.objectContaining({ id: kept.id, visibility: 'private' }),
    ])
  })

  it('a Google weekday change keeps the hand-hidden sessions hidden on their new day', async () => {
    const seriesId = await importWeekly()
    await hideUpcoming(seriesId)
    read.listGoogleEvents.mockResolvedValueOnce(listed([WEEKLY_FRIDAY], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.every((row) => row.startAt!.getUTCDay() === 5)).toBe(true)
    expect(rows.filter((row) => row.visibility !== 'private' || row.locationVisible)).toEqual([])
  })
})

const MS_PER_MINUTE = 60_000
/** The sessions' length in the zone-change cases. */
const SESSION_MS = 30 * MS_PER_MINUTE
const AUCKLAND = 'Pacific/Auckland'

/** A weekly master at `start` (a local wall clock with its offset) in `timeZone`. */
function weekly(id: string, start: string, timeZone: string, byDay: string): GoogleEvent {
  const startAt = new Date(start)
  return {
    id,
    etag: '"1"',
    status: 'confirmed',
    summary: 'Stretch',
    description: 'Ten minutes',
    location: 'Home',
    iCalUID: `${id}@google.com`,
    start: { dateTime: start, timeZone },
    end: { dateTime: new Date(startAt.getTime() + SESSION_MS).toISOString(), timeZone },
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${byDay}`],
  }
}

/** The first sync of `item`, then the person shares the series and every session of it. */
async function importSharedMaster(item: GoogleEvent, calendarZone: string): Promise<string> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: calendarZone,
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed([item], 'token-1'))
  expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
  const seriesId = await seriesIdOf(item.id!)
  await db
    .update(eventSeries)
    .set({ ...SERIES_SHARING, details: [...SHARED_NOTE] })
    .where(eq(eventSeries.id, seriesId))
  await db
    .update(events)
    .set({ ...SERIES_SHARING, details: [...SHARED_NOTE] })
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
  return seriesId
}

/** The calendar date of an instant in `timeZone`. */
function dateIn(timeZone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(at)
}

/** The same instants: Monday to Friday 21:00 UTC is Tuesday to Saturday 10:00 in Auckland. */
const EVENING_ID = 'share0004'
const EVENING_UTC = weekly(EVENING_ID, '2027-01-04T21:00:00Z', 'UTC', 'MO,TU,WE,TH,FR')
const EVENING_AUCKLAND = weekly(EVENING_ID, '2027-01-05T10:00:00+13:00', AUCKLAND, 'TU,WE,TH,FR,SA')
/** Three sessions the person made stricter by hand, each its own way. */
const HAND_SET: readonly (readonly [Date, Partial<Sharing>])[] = [
  [new Date('2027-01-11T21:00:00Z'), { visibility: 'private' }],
  [new Date('2027-01-12T21:00:00Z'), { visibility: 'busy' }],
  [new Date('2027-01-13T21:00:00Z'), { locationVisible: false, descriptionVisible: false }],
]

describe('a Google zone change keeps each hand-set session on its own instant', () => {
  it.each([
    ['east, UTC to Auckland', EVENING_UTC, EVENING_AUCKLAND, 'UTC'],
    ['west, Auckland to UTC', EVENING_AUCKLAND, EVENING_UTC, AUCKLAND],
  ])('%s', async (_, first, changed, calendarZone) => {
    const seriesId = await importSharedMaster(first, calendarZone)
    for (const [at, sharing] of HAND_SET) {
      const row = await rowAt(seriesId, at)
      await db.update(events).set(sharing).where(eq(events.id, row.id))
    }
    read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...changed, etag: '"2"' }], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(HAND_SET.length)
    expect(rows.every((row) => row.startAt!.getUTCHours() === 21)).toBe(true)
    const handSet = new Map(HAND_SET.map(([at, sharing]) => [at.getTime(), sharing]))
    expect(rows.map((row) => [row.startAt!.toISOString(), sharingOf(row)])).toEqual(
      rows.map((row) => [
        row.startAt!.toISOString(),
        { ...SERIES_SHARING, ...handSet.get(row.startAt!.getTime()) },
      ]),
    )
  })
})

const KEPT_ID = 'share0005'
/** Monday, Wednesday, Friday 03:23 in Auckland: 14:23 UTC the day before. */
const KEPT_AUCKLAND = weekly(KEPT_ID, '2027-01-04T03:23:00+13:00', AUCKLAND, 'MO,WE,FR')
/** Google moves it to 23:23 UTC, Sunday, Tuesday, Thursday. */
const KEPT_UTC_LATE = weekly(KEPT_ID, '2027-01-03T23:23:00Z', 'UTC', 'SU,TU,TH')
/** Monday, Wednesday, Friday 14:23 UTC. */
const KEPT_UTC = weekly(KEPT_ID, '2027-01-04T14:23:00Z', 'UTC', 'MO,WE,FR')
/** Google moves it to Auckland 10:00 Tuesday, Thursday, Saturday: 21:00 UTC the day before. */
const KEPT_AUCKLAND_LATE = weekly(KEPT_ID, '2027-01-05T10:00:00+13:00', AUCKLAND, 'TU,TH,SA')

describe('a Google zone change adds no second session beside a checked-in one', () => {
  it.each([
    [
      'west, Auckland to UTC',
      KEPT_AUCKLAND,
      KEPT_UTC_LATE,
      AUCKLAND,
      new Date('2027-01-10T14:23:00Z'),
    ],
    [
      'east, UTC to Auckland',
      KEPT_UTC,
      KEPT_AUCKLAND_LATE,
      'UTC',
      new Date('2027-01-11T14:23:00Z'),
    ],
  ])('%s', async (_, first, changed, calendarZone, keptAt) => {
    const seriesId = await importSharedMaster(first, calendarZone)
    const kept = await rowAt(seriesId, keptAt)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, kept.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: kept.id,
      seriesId,
      occurredAt: keptAt,
      results: [],
    })
    read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...changed, etag: '"2"' }], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(1)
    // Alone on its day in either zone.
    for (const zone of ['UTC', AUCKLAND]) {
      expect(rows.filter((row) => dateIn(zone, row.startAt!) === dateIn(zone, keptAt))).toEqual([
        expect.objectContaining({ id: kept.id, visibility: 'private' }),
      ])
    }
  })
})

const CLIMB_ID = 'share0006'
/** Every other week, Monday, Wednesday and Friday 07:00 UTC: a rule Cybond can't repeat. */
const CLIMB: GoogleEvent = {
  id: CLIMB_ID,
  etag: '"1"',
  status: 'confirmed',
  summary: 'Climb',
  location: 'The wall',
  iCalUID: `${CLIMB_ID}@google.com`,
  start: { dateTime: '2027-01-04T07:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-04T08:00:00Z', timeZone: 'UTC' },
  recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR'],
}
/** Google's instances of it, upcoming at the first sync. */
const CLIMB_SLOTS = [
  '2027-01-06T07:00:00Z',
  '2027-01-08T07:00:00Z',
  '2027-01-18T07:00:00Z',
  '2027-01-20T07:00:00Z',
]
const CLIMB_INSTANCES: GoogleEvent[] = CLIMB_SLOTS.map((iso) => {
  const at = new Date(iso)
  const end = new Date(at.getTime() + MS_PER_HOUR).toISOString()
  return {
    id: `${CLIMB_ID}_${iso.replace(/[-:]/g, '')}`,
    etag: '"i1"',
    status: 'confirmed',
    summary: 'Climb',
    location: 'The wall',
    iCalUID: CLIMB.iCalUID,
    recurringEventId: CLIMB_ID,
    originalStartTime: { dateTime: iso, timeZone: 'UTC' },
    start: { dateTime: iso, timeZone: 'UTC' },
    end: { dateTime: end, timeZone: 'UTC' },
  }
})
/** The rule made plain weekly: Cybond repeats it now. */
const CLIMB_WEEKLY: GoogleEvent = {
  ...CLIMB,
  etag: '"2"',
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'],
}
/** The second instance, which the person shares by hand. */
const SHARED_SLOT = new Date(CLIMB_SLOTS[1]!)
/** The third sync's clock. */
const AFTER = new Date('2027-01-05T14:00:00Z')

/** The first sync imports the instances; the person then makes one public, place shown. */
async function importClimbShared(): Promise<string> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed([CLIMB], 'token-1'))
  read.listGoogleInstances.mockResolvedValueOnce(CLIMB_INSTANCES)
  expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
  const [row] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.startAt, SHARED_SLOT)))
  await db
    .update(events)
    .set({
      visibility: 'public',
      locationVisible: true,
      updatedAt: new Date(NOW.getTime() + MS_PER_HOUR / 2),
    })
    .where(eq(events.id, row!.id))
  return row!.id
}

/** The upcoming rows of the series `CLIMB_ID` now names. */
async function climbRows() {
  return upcomingOf(await seriesIdOf(CLIMB_ID))
}

describe("Google's private flag wins over a hand-loosened session of a converted rule", () => {
  it('when Google makes the rule plain weekly and private at once', async () => {
    const sharedId = await importClimbShared()
    const changed = { ...CLIMB_WEEKLY, visibility: 'private' }
    // The delta, then the full list a converting master asks for.
    read.listGoogleEvents.mockResolvedValue(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await climbRows()
    expect(rows.map((row) => row.id)).toContain(sharedId)
    expect(rows.filter((row) => row.visibility !== 'private')).toEqual([])
  })

  it('when Google marks the converted rule private in a later sync', async () => {
    const sharedId = await importClimbShared()
    read.listGoogleEvents.mockResolvedValue(listed([CLIMB_WEEKLY], 'token-2'))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
    // Google's default level keeps the person's own.
    const [shared] = await db.select().from(events).where(eq(events.id, sharedId))
    expect(shared).toMatchObject({ visibility: 'public', seriesId: await seriesIdOf(CLIMB_ID) })

    const changed = { ...CLIMB_WEEKLY, etag: '"3"', visibility: 'private' }
    read.listGoogleEvents.mockResolvedValue(listed([changed], 'token-3'))
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })

    const rows = await climbRows()
    expect(rows.map((row) => row.id)).toContain(sharedId)
    expect(rows.filter((row) => row.visibility !== 'private')).toEqual([])
  })
})

/** The same 07:00 Thursdays moved to Wednesday, same time and zone. */
const WEEKLY_WEDNESDAY: GoogleEvent = {
  ...WEEKLY,
  etag: '"2"',
  start: { dateTime: '2027-01-06T07:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-06T08:00:00Z', timeZone: 'UTC' },
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=WE'],
}

/** Keeps `row` through a rebuild the way the person can: a check-in, or fixing it. */
async function keepRow(how: 'checked in' | 'fixed', id: string, seriesId: string, at: Date) {
  if (how === 'fixed') {
    await db.update(events).set({ fixed: true }).where(eq(events.id, id))
    return
  }
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: id, seriesId, occurredAt: at, results: [] })
}

describe('a Google weekday change beside a kept session the person made private', () => {
  it.each([
    ['checked in', 'Friday', WEEKLY_FRIDAY, '2027-01-15'],
    ['checked in', 'Wednesday', WEEKLY_WEDNESDAY, '2027-01-13'],
    ['fixed', 'Friday', WEEKLY_FRIDAY, '2027-01-15'],
    ['fixed', 'Wednesday', WEEKLY_WEDNESDAY, '2027-01-13'],
  ] as const)('a %s one: the new %s that week is private too', async (how, _, changed, newDay) => {
    const seriesId = await importWeekly()
    const kept = await rowAt(seriesId, SECOND_THURSDAY)
    await db
      .update(events)
      .set({ visibility: 'private', locationVisible: false })
      .where(eq(events.id, kept.id))
    await keepRow(how, kept.id, seriesId, SECOND_THURSDAY)
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.find((row) => row.id === kept.id)).toMatchObject({ visibility: 'private' })
    expect(
      rows
        .filter((row) => utcDate(row.startAt!) === newDay)
        .map((row) => [row.visibility, row.locationVisible]),
    ).toEqual([['private', false]])
  })
})

/** The daily 07:00 master moved to Auckland, the same 07:00 wall clock: 18:00 UTC the day before. */
const MASTER_AUCKLAND: GoogleEvent = {
  ...MASTER,
  etag: '"2"',
  start: { dateTime: '2027-01-01T07:00:00+13:00', timeZone: AUCKLAND },
  end: { dateTime: '2027-01-01T08:00:00+13:00', timeZone: AUCKLAND },
}

describe('a Google zone change holds a hand-hidden session on its day in the new zone', () => {
  it('the new Thursday in Auckland stays as hidden as the Thursday the person hid', async () => {
    const seriesId = await importSharedMaster(MASTER, 'UTC')
    const hidden = await rowAt(seriesId, SECOND_THURSDAY)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, hidden.id))
    read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER_AUCKLAND], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.every((row) => row.startAt!.getUTCHours() === 18)).toBe(true)
    // Thursday the 14th in Auckland (its day in the new zone) and the row on its
    // UTC day (its day in the stored zone): no other.
    expect(
      rows
        .filter((row) => row.visibility !== 'public')
        .map((row) => [row.startAt!.toISOString(), row.visibility]),
    ).toEqual([
      ['2027-01-13T18:00:00.000Z', 'private'],
      ['2027-01-14T18:00:00.000Z', 'private'],
    ])
  })
})

/** A daily 18:00 UTC master, then the same 18:00 wall clock in Auckland: 05:00 UTC. */
const EVENING_DAILY_ID = 'share0007'
const EVENING_DAILY: GoogleEvent = {
  ...MASTER,
  id: EVENING_DAILY_ID,
  iCalUID: `${EVENING_DAILY_ID}@google.com`,
  start: { dateTime: '2027-01-01T18:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-01T19:00:00Z', timeZone: 'UTC' },
}
const EVENING_DAILY_AUCKLAND: GoogleEvent = {
  ...EVENING_DAILY,
  etag: '"2"',
  start: { dateTime: '2027-01-01T18:00:00+13:00', timeZone: AUCKLAND },
  end: { dateTime: '2027-01-01T19:00:00+13:00', timeZone: AUCKLAND },
}
/** Thursday the 14th 18:00 UTC: Friday the 15th 07:00 in Auckland. */
const EVENING_KEPT = new Date('2027-01-14T18:00:00Z')

describe('a Google zone change holds back one row per kept session', () => {
  it('a checked-in session takes its own Auckland day, and the days beside it keep theirs', async () => {
    const seriesId = await importSharedMaster(EVENING_DAILY, 'UTC')
    const kept = await rowAt(seriesId, EVENING_KEPT)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, kept.id))
    await keepRow('checked in', kept.id, seriesId, EVENING_KEPT)
    read.listGoogleEvents.mockResolvedValueOnce(listed([EVENING_DAILY_AUCKLAND], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const rows = await upcomingOf(seriesId)
    const byDay = new Map<string, (typeof rows)[number][]>()
    for (const row of rows) {
      const day = dateIn(AUCKLAND, row.startAt!)
      byDay.set(day, [...(byDay.get(day) ?? []), row])
    }
    // One session on each Auckland day around it, the kept one alone on its own.
    for (const day of ['2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15', '2027-01-16']) {
      expect(byDay.get(day), day).toHaveLength(1)
    }
    expect(byDay.get(dateIn(AUCKLAND, EVENING_KEPT))).toEqual([
      expect.objectContaining({ id: kept.id, visibility: 'private' }),
    ])
    // The new row beside it on its UTC day is no looser than it.
    expect(byDay.get('2027-01-14')).toEqual([
      expect.objectContaining({ startAt: new Date('2027-01-14T05:00:00Z'), visibility: 'private' }),
    ])
  })
})

const OTHER_CAL = 'sharing-other@example.com'
/** The daily master's 7 January session, moved two hours later in Google. */
const OVERRIDE: GoogleEvent = {
  id: `${MASTER_ID}_20270107T070000Z`,
  etag: '"o1"',
  status: 'confirmed',
  summary: 'Run',
  iCalUID: MASTER.iCalUID,
  recurringEventId: MASTER_ID,
  originalStartTime: { dateTime: '2027-01-07T07:00:00Z', timeZone: 'UTC' },
  start: { dateTime: '2027-01-07T09:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2027-01-07T10:00:00Z', timeZone: 'UTC' },
}

async function selectCalendar(calendarId: string): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: calendarId,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
}

describe("Google's private flag wins when a deselected calendar's series moves", () => {
  // At 'friends' the flag makes the move rewrite the series; at 'private' the series
  // is still as imported and stays unwritten, and the override row is reached anyway.
  it.each(['friends', 'private'] as const)(
    'a %s series and its hand-loosened override row end up private',
    async (level) => {
      await selectCalendar(CAL)
      read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER, OVERRIDE], 'token-1'))
      expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      const seriesId = await seriesIdOf(MASTER_ID)
      const overrideAt = new Date(OVERRIDE.start!.dateTime!)
      const override = await rowAt(seriesId, overrideAt)
      await db.update(eventSeries).set({ visibility: level }).where(eq(eventSeries.id, seriesId))
      await db
        .update(events)
        .set({ visibility: level })
        .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
      await db
        .update(events)
        .set({ visibility: 'public', updatedAt: new Date(NOW.getTime() + MS_PER_HOUR / 2) })
        .where(eq(events.id, override.id))
      await setImportCalendarSelected(OWNER, CAL, false, LATER)

      await selectCalendar(OTHER_CAL)
      const changed = { ...MASTER, etag: '"2"', visibility: 'private' }
      read.listGoogleEvents.mockResolvedValueOnce(listed([changed, OVERRIDE], 'token-b'))
      expect(await syncGoogleCalendar(OWNER, OTHER_CAL, AFTER)).toMatchObject({ kind: 'synced' })

      // The same series moved here: no second one beside it.
      const series = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
      expect(series.map((s) => [s.id, s.visibility])).toEqual([[seriesId, 'private']])
      const rows = await upcomingOf(seriesId)
      expect(rows.length).toBeGreaterThan(CHANGES.length)
      expect(rows.filter((row) => row.visibility !== 'private')).toEqual([])
      expect(rows.find((row) => row.id === override.id)).toMatchObject({ visibility: 'private' })
    },
  )
})
