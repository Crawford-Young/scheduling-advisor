import { and, asc, eq, isNotNull } from 'drizzle-orm'
import type { Mock } from 'vitest'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'

// A person's Google calendar as a test says it stands, synced by the real sync
// (cybond-specs#90). The caller mocks the Google read client; every other part
// is real.

export const CALENDAR = 'origin@example.test'
const MS_PER_MINUTE = 60_000
export const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
export const NINE = 9 * 60
const LENGTH_MIN = 30
/** The weeks a rebuild and a first sync fill, as the tests count them. */
export const WEEKS = 8
export const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

/** The first Monday at least a day away: day 0 of every test. */
export const MONDAY = ((): number => {
  let at = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY + MS_PER_DAY
  while (new Date(at).getUTCDay() !== 1) at += MS_PER_DAY
  return at
})()

/** An instant `day` days from day 0, `minutes` past its midnight. */
export const at = (day: number, minutes = NINE): Date =>
  new Date(MONDAY + day * MS_PER_DAY + minutes * MS_PER_MINUTE)
export const week = (n: number, minutes = NINE): Date => at(n * DAYS_PER_WEEK, minutes)
/** The same Monday slot in each of the weeks `from` to `to`, not counting `to`. */
export const weeks = (from: number, to: number, minutes = NINE): string[] =>
  Array.from({ length: to - from }, (_, i) => week(from + i, minutes).toISOString())
export const dayOf = (instant: Date): string => instant.toISOString().slice(0, 10)
export const ical = (instant: Date): string =>
  instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')

let etag = 0
/** A Google event in UTC, `minutes` long; each one made has an etag of its own. */
export function item(id: string, start: Date, more: Partial<GoogleEvent> = {}): GoogleEvent {
  const end = new Date(start.getTime() + LENGTH_MIN * MS_PER_MINUTE)
  return {
    id,
    etag: `"${++etag}"`,
    status: 'confirmed',
    summary: 'Gym',
    start: { dateTime: start.toISOString(), timeZone: 'UTC' },
    end: { dateTime: end.toISOString(), timeZone: 'UTC' },
    iCalUID: `${id}@example.test`,
    ...more,
  }
}

export const weekly = (
  id: string,
  start: Date,
  rule = '',
  more: Partial<GoogleEvent> = {},
): GoogleEvent => item(id, start, { recurrence: [`RRULE:FREQ=WEEKLY${rule}`], ...more })

/** The occurrence of `master` at `original`, as Google lists one that was changed. */
export const child = (
  master: string,
  original: Date,
  start: Date,
  more: Partial<GoogleEvent> = {},
): GoogleEvent =>
  item(`${master}_${ical(original)}`, start, {
    recurringEventId: master,
    originalStartTime: { dateTime: original.toISOString(), timeZone: 'UTC' },
    iCalUID: `${master}@example.test`,
    ...more,
  })

export interface GoogleRead {
  readonly listGoogleEvents: Mock
  readonly listGoogleInstances: Mock
}

export async function addPerson(id: string, name: string): Promise<void> {
  await db.insert(users).values({ id, email: `${name}@example.test`, name })
  await db.insert(googleImportCalendars).values({
    userId: id,
    calendarId: CALENDAR,
    summary: 'Me',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
}

/** Runs `userId`'s sync over what Google lists now. */
export async function sync(
  read: GoogleRead,
  userId: string,
  items: readonly GoogleEvent[],
  instances: readonly GoogleEvent[] = [],
): Promise<void> {
  read.listGoogleEvents.mockResolvedValue({
    kind: 'events',
    events: [...items],
    nextSyncToken: `token-${++etag}`,
  })
  read.listGoogleInstances.mockResolvedValue([...instances])
  const outcome = await syncGoogleCalendar(userId, CALENDAR, new Date())
  if (outcome.kind !== 'synced') throw new Error(`The sync ended as ${JSON.stringify(outcome)}`)
}

export interface Session {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly seriesId: string | null
  readonly importKeys: string[] | null
  readonly importDay: string | null
}

export async function sessions(userId: string): Promise<Session[]> {
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      seriesId: events.seriesId,
      importKeys: events.importKeys,
      importDay: events.importDay,
    })
    .from(events)
    .where(and(eq(events.userId, userId), isNotNull(events.startAt)))
    .orderBy(asc(events.startAt), asc(events.title))
  return rows.map(({ startAt, ...row }) => ({ ...row, start: startAt!.toISOString() }))
}

/** Where every session of `userId` starts from day 0 on, up to the end of the near weeks. */
export async function starts(userId: string, before = week(WEEKS)): Promise<string[]> {
  return (await sessions(userId))
    .map(({ start }) => start)
    .filter((start) => start >= at(0, 0).toISOString() && start < before.toISOString())
}

/** The session of `userId` that starts at `start`. */
export async function sessionAt(userId: string, start: Date): Promise<Session> {
  const found = (await sessions(userId)).filter((row) => row.start === start.toISOString())
  if (found.length !== 1) throw new Error(`${found.length} sessions at ${start.toISOString()}`)
  return found[0]!
}

/** The deleted days each marked series of `userId` holds. */
export async function skips(userId: string): Promise<(readonly string[] | null)[]> {
  const rows = await db
    .select({ importSkips: eventSeries.importSkips })
    .from(eventSeries)
    .where(eq(eventSeries.userId, userId))
    .orderBy(asc(eventSeries.startsAt), asc(eventSeries.createdAt))
  return rows.map((row) => row.importSkips)
}

export async function linkedSeries(userId: string, googleEventId: string): Promise<string> {
  const [row] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(
      and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.googleEventId, googleEventId)),
    )
  return row!.seriesId!
}
