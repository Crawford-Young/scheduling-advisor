import { and, asc, eq, gt, gte, inArray, isNotNull, lt, or, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, users } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { shiftDate } from '@/lib/day-rating'
import { listTrackedSeries, type Habit } from '@/lib/habits'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { wallClockToUtc } from '@/lib/series-generation'
import type { DistanceUnit, MassUnit } from '@/lib/units'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { zonedWeekBounds } from '@/lib/weekly-fit'
import { getSeriesForUser } from '@/server/queries/series'

// The owner-bound queries the read cores share (docs/agents/mcp-core.md,
// docs/agents/api-v1.md): reads.ts answers a model from them, app-reads.ts the
// phone app. Rows leave here raw, so each core shapes its own answer, field by
// field, and one can change without the other. A PLAIN module, never
// 'use server' and never client-reachable: `userId` comes from a verified
// identity, and every query binds it.

/** What every read answers when the database fails, whatever the cause. */
export const READ_FAILED = 'Could not read that. Try again.'

export const SINGLE_ROW_LIMIT = 1
/** Hour, minute, second and millisecond of the start of a day. */
const MIDNIGHT = [0, 0, 0, 0] as const

interface ReadData<T> {
  readonly data: T
}
interface Failure {
  readonly error: unknown
}
export type ReadResult<T> = ReadData<T> | Failure

/**
 * Only what a result needs, so a sharing column never leaves the database. The
 * colour and the reminder lead time are the app's alone: the MCP readers build
 * their answers without them.
 */
export const EVENT_COLUMNS = {
  id: events.id,
  title: events.title,
  startAt: events.startAt,
  endAt: events.endAt,
  allDay: events.allDay,
  status: events.status,
  fixed: events.fixed,
  tracked: events.tracked,
  seriesId: events.seriesId,
  location: events.location,
  color: events.color,
  remindMinutesBefore: events.remindMinutesBefore,
  description: events.description,
  details: events.details,
}

export type EventRow = Pick<(typeof events)['$inferSelect'], keyof typeof EVENT_COLUMNS>
export type SeriesRow = Awaited<ReturnType<typeof getSeriesForUser>>[number]

/** Local dates (`YYYY-MM-DD`), both included, read in `timeZone`. */
export interface ZonedRange {
  readonly from: string
  readonly to: string
  readonly timeZone: string
}

/** The last event already answered: the next page starts after it. */
export interface EventPosition {
  readonly startAt: Date
  readonly id: string
}

export interface PersonRow {
  readonly name: string | null
  readonly timezone: string
  readonly massUnit: MassUnit
  readonly distanceUnit: DistanceUnit
}

/** The user's own name, zone and units; undefined for a user since deleted. */
export async function personRow(userId: string): Promise<PersonRow | undefined> {
  const [row] = await db
    .select({
      name: users.name,
      timezone: users.timezone,
      massUnit: users.massUnit,
      distanceUnit: users.distanceUnit,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(SINGLE_ROW_LIMIT)
  return row
}

/** Whether the user reads times on a 24-hour clock; false until they choose. */
export async function readsOn24hClock(userId: string): Promise<boolean> {
  const [prefs] = await db
    .select({ use24h: calendarPrefs.use24h })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
    .limit(SINGLE_ROW_LIMIT)
  return prefs?.use24h ?? false
}

export interface ProfilePrefs {
  readonly use24h: boolean
  readonly remindersEnabled: boolean
}

/** The calendar preferences the app's profile answers; both false until the user has a row. */
export async function profilePrefs(userId: string): Promise<ProfilePrefs> {
  const [prefs] = await db
    .select({
      use24h: calendarPrefs.use24h,
      remindersEnabled: calendarPrefs.remindersEnabled,
    })
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, userId))
    .limit(SINGLE_ROW_LIMIT)
  return prefs ?? { use24h: false, remindersEnabled: false }
}

/** The user's stored zone; UTC when the row is gone or holds a name Intl does not accept. */
export async function storedTimeZone(userId: string): Promise<string> {
  const [row] = await db
    .select({ timezone: users.timezone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(SINGLE_ROW_LIMIT)
  return resolveViewerTimeZone(row?.timezone)
}

/** The instant a local date (`YYYY-MM-DD`) begins in `timeZone`. */
function zonedMidnight(date: string, timeZone: string): Date {
  const day = new Date(`${date}T00:00:00Z`)
  return wallClockToUtc(
    timeZone,
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    ...MIDNIGHT,
  )
}

/**
 * Runs one read's queries. Anything thrown is logged with the caller's id,
 * the read's name and the error's class name, and answers `READ_FAILED`.
 * The error itself is never logged: a driver error's message carries the
 * statement and its bound values, which are the user's own text.
 */
export async function guarded<T>(
  read: string,
  userId: string,
  run: () => Promise<ReadResult<T>>,
): Promise<ReadResult<T>> {
  try {
    return await run()
  } catch (error) {
    logger.error({ userId, read, errorName: errorName(unwrapQueryError(error)) }, 'A read failed')
    return { error: READ_FAILED }
  }
}

/** The rows after (`startAt`, `id`) in start-then-id order. */
export function afterStart({ startAt, id }: EventPosition): SQL | undefined {
  return or(gt(events.startAt, startAt), and(eq(events.startAt, startAt), gt(events.id, id)))
}

/**
 * `userId`'s timed events that start inside `range`, in start order; the id
 * breaks a tie between equal starts, so a page ends at the same place every
 * time.
 */
export async function scheduleRows(
  userId: string,
  { from, to, timeZone }: ZonedRange,
  limit: number,
  after?: EventPosition,
): Promise<EventRow[]> {
  return db
    .select(EVENT_COLUMNS)
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        gte(events.startAt, zonedMidnight(from, timeZone)),
        lt(events.startAt, zonedMidnight(shiftDate(to, 1), timeZone)),
        after === undefined ? undefined : afterStart(after),
      ),
    )
    .orderBy(asc(events.startAt), asc(events.id))
    .limit(limit)
}

/** One of `userId`'s events; undefined for another person's id as for a missing one. */
export async function eventRow(userId: string, id: string): Promise<EventRow | undefined> {
  const [row] = await db
    .select(EVENT_COLUMNS)
    .from(events)
    .where(and(eq(events.id, id), eq(events.userId, userId)))
    .limit(SINGLE_ROW_LIMIT)
  return row
}

/** A stored check-in; `results` is unread JSON until a schema has parsed it. */
export interface CheckInRow {
  readonly id: string
  readonly routeId: string | null
  readonly results: unknown
  readonly updatedAt: Date
}

export interface EventCheckInRow extends CheckInRow {
  readonly eventId: string | null
}

const CHECK_IN_COLUMNS = {
  id: checkIns.id,
  routeId: checkIns.routeId,
  results: checkIns.results,
  updatedAt: checkIns.updatedAt,
}

/** The check-ins on `userId`'s events among `eventIds`, in no order; no query for no id. */
export async function checkInRows(
  userId: string,
  eventIds: readonly string[],
): Promise<EventCheckInRow[]> {
  if (eventIds.length === 0) return []
  return db
    .select({ ...CHECK_IN_COLUMNS, eventId: checkIns.eventId })
    .from(checkIns)
    .where(and(eq(checkIns.userId, userId), inArray(checkIns.eventId, [...eventIds])))
}

/** The check-in on one of `userId`'s events, if any. */
export async function checkInRow(userId: string, eventId: string): Promise<CheckInRow | undefined> {
  const [row] = await db
    .select(CHECK_IN_COLUMNS)
    .from(checkIns)
    .where(and(eq(checkIns.userId, userId), eq(checkIns.eventId, eventId)))
    .limit(SINGLE_ROW_LIMIT)
  return row
}

/**
 * `userId`'s habits (tracked series) in title order, ties by id, with the
 * count of the week, in `timeZone`, that holds `now`. Occurrences are loaded
 * from the start of that week on: the count and the next session need nothing
 * earlier.
 */
export async function trackedSeries(
  userId: string,
  now: Date,
  timeZone: string,
): Promise<Habit<SeriesRow>[]> {
  const [series, occurrences] = await Promise.all([
    getSeriesForUser(userId),
    db
      .select({
        id: events.id,
        seriesId: events.seriesId,
        startAt: events.startAt,
        status: events.status,
      })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          isNotNull(events.seriesId),
          gte(events.startAt, zonedWeekBounds(now, timeZone).start),
        ),
      ),
  ])
  // In id order first: `listTrackedSeries` sorts by title and keeps the order of a tie.
  const byId = [...series].sort((a, b) => (a.id < b.id ? -1 : 1))
  return listTrackedSeries(byId, occurrences, now, timeZone)
}
