import { z } from 'zod'
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, dayRatings, eventSeries, events, users } from '@/db/schema'
import { MAX_DETAIL_LINES_PER_EVENT, summarizeStoredDetails } from '@/lib/chat/detail-summary'
import { readWholeEventCheckIn, sessionAnswer, type DayAnswer } from '@/lib/day-check-in'
import { unwrapQueryError } from '@/lib/db-errors'
import { daysBefore, shiftDate } from '@/lib/day-rating'
import { listTrackedSeries, toHabitToolSummary, type HabitToolSummary } from '@/lib/habits'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'
import {
  UNTRUSTED_DESCRIPTION_MAX,
  UNTRUSTED_DETAIL_MAX,
  UNTRUSTED_LOCATION_MAX,
  UNTRUSTED_NOTE_MAX,
  UNTRUSTED_TITLE_MAX,
  sanitizeUntrusted,
  sanitizeUntrustedMultiline,
  sanitizeUntrustedMultilineOrNull,
  sanitizeUntrustedOrNull,
} from '@/lib/mcp/untrusted-content'
import { reportMessage } from '@/lib/report-error'
import { instantSchema } from '@/lib/schemas/instant'
import { checkInResultsSchema } from '@/lib/schemas/session-plan'
import { SEARCH_QUERY_MAX_LENGTH } from '@/lib/schemas/search'
import { wallClockToUtc } from '@/lib/series-generation'
import { BASE_SLOT, type SeriesSlot } from '@/lib/schemas/series-variants'
import { describeSeriesPattern } from '@/lib/series-pattern-words'
import { mergeRoots } from '@/lib/series-merge'
import { escapeLikePattern } from '@/lib/sql-like'
import { NOT_FOUND } from '@/lib/refusals'
import { minutesToTimeString } from '@/lib/time-of-day'
import { resolveTimeZone, resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { zonedWeekBounds } from '@/lib/weekly-fit'
import { cursorSchema, encodeCursor, fitPage, pageLimitSchema } from '@/server/core/paging'
import { getSeriesForUser } from '@/server/queries/series'

// The read core for the MCP read tools (cybond-specs#37,
// docs/agents/mcp-core.md). A PLAIN module, never 'use server' and never
// client-reachable: each function takes the caller's `userId` as an argument,
// so it must only be called with an id already derived from a verified
// identity. Every query binds `user_id = userId`; an id the caller does not
// own answers `Not found`, the same as an id that does not exist. Results are
// built field by field (never a row spread), every user-written string goes
// through `sanitizeUntrusted` (descriptions and notes through
// `sanitizeUntrustedMultiline`, which keeps their line breaks), and each
// result names those fields in `untrustedFields`. Nothing here reads a
// friend's data, a profile, an email, a birth year or a token balance.
// tests/unit/server-core-boundary.test.ts enforces the boundary.
//
// A read never throws. Input that does not parse answers `{ error }` before
// any query, and a failure while reading (the database, above all) is logged
// by ids only and answers the fixed `READ_FAILED`.
//
// Every list read is paged (`paging.ts`): it takes `limit` and `cursor`,
// answers at most `limit` items and at most `ANSWER_BYTE_BUDGET` bytes, and
// answers `nextCursor`, the position after its last item, when the list goes
// on (null on the last page). A cursor only names a position: the owner bind
// stays in every query.

export { NOT_FOUND }
/** What every read answers when the database fails, whatever the cause. */
export const READ_FAILED = 'Could not read that. Try again.'

/** The longest span `getScheduleFor` reads, both end dates included. */
export const MAX_SCHEDULE_DAYS = 31
/** The longest span `getDayRatingsFor` reads, both end dates included. */
export const MAX_DAY_RATING_DAYS = 92

/** The years a date may fall in: wide for a calendar, and far inside what `Date` can hold. */
export const MIN_DATE_YEAR = 2000
export const MAX_DATE_YEAR = 2100

const SINGLE_ROW_LIMIT = 1
/** One row past the page is asked for, so a cut is known without a count query. */
const NEXT_PAGE_PROBE_ROWS = 1
const YEAR_DIGITS = 4
/** Postgres text cannot hold U+0000: a query carrying one would fail in the driver. */
const NUL = String.fromCodePoint(0)
/** Hour, minute, second and millisecond of the start of a day. */
const MIDNIGHT = [0, 0, 0, 0] as const

interface ReadData<T> {
  readonly data: T
}
interface Failure {
  readonly error: unknown
}
export type ReadResult<T> = ReadData<T> | Failure

/** One event as the MCP read tools report it. Sharing, colour and reminder fields never leave. */
export interface McpEvent {
  readonly id: string
  readonly title: string
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly status: string
  readonly fixed: boolean
  readonly tracked: boolean
  readonly seriesId: string | null
  /** The series' pattern in words ("Mon, Wed, Fri"); null for a one-off. */
  readonly seriesPattern: string | null
  readonly location: string | null
  readonly description: string | null
  /** One-line block summaries, capped, never the raw blocks. */
  readonly details: readonly string[]
}

/** A search hit: enough to pick an event; `getEventFor` reads the rest. */
export interface McpEventSummary {
  readonly id: string
  readonly title: string
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly status: string
  readonly location: string | null
}

export interface McpCheckIn {
  readonly answer: DayAnswer
  /** The whole-event note; empty for a session check-in, whose notes sit on its items. */
  readonly note: string
}

export interface McpEventWithCheckIn extends McpEvent {
  readonly checkIn: McpCheckIn | null
}

export interface McpDayRating {
  readonly date: string
  readonly rating: number
}

export interface McpSchedule {
  readonly timeZone: string
  readonly events: readonly McpEvent[]
  /** Where the next page starts; null on the last page. */
  readonly nextCursor: string | null
  readonly untrustedFields: readonly string[]
}

export interface McpSearchResults {
  readonly events: readonly McpEventSummary[]
  readonly nextCursor: string | null
  readonly untrustedFields: readonly string[]
}

export interface McpEventResult {
  readonly event: McpEventWithCheckIn
  readonly untrustedFields: readonly string[]
}

export interface McpHabits {
  /** The zone "this week" was counted in, so a caller can see a UTC fallback. */
  readonly timeZone: string
  readonly habits: readonly HabitToolSummary[]
  readonly nextCursor: string | null
  readonly untrustedFields: readonly string[]
}

/** One time of the day a series runs at (cybond-specs#58); slot 0 is the series' own. */
export interface McpSeriesSlot {
  readonly slot: number
  /** Null when its events take the series' name. */
  readonly title: string | null
  /** Local start time, `HH:MM`. */
  readonly time: string
  readonly durationMin: number
  /** The weekdays it runs on (0 is Sunday), or null for every day of the pattern. */
  readonly weekdays: readonly number[] | null
}

/** One weekday's own take on one time of a series: its title and start time, when set. */
export interface McpSeriesVariant {
  /** 0 is Sunday. */
  readonly weekday: number
  /** The `slots` entry it changes. */
  readonly slot: number
  readonly title: string | null
  /** Local start time, `HH:MM`. */
  readonly time: string | null
}

/** A series another one was merged into: listed only under that one. */
export interface McpMergedSeries {
  readonly id: string
  readonly name: string
}

/** One series as `list_series` reports it. Sharing and colour fields never leave. */
export interface McpSeries {
  readonly id: string
  readonly name: string
  /** The pattern in words, as the app shows it: "Mon, Wed, Fri: 2 variants". */
  readonly pattern: string
  readonly tracked: boolean
  /** The start of the series' next occurrence (now or later), or null. */
  readonly nextOccurrence: string | null
  /** Every occurrence on the calendar, past and upcoming. */
  readonly occurrenceCount: number
  readonly mergedFrom: readonly McpMergedSeries[]
  readonly slots: readonly McpSeriesSlot[]
  readonly variants: readonly McpSeriesVariant[]
}

export interface McpSeriesList {
  readonly series: readonly McpSeries[]
  readonly nextCursor: string | null
  readonly untrustedFields: readonly string[]
}

export interface McpDayRatings {
  readonly ratings: readonly McpDayRating[]
  readonly nextCursor: string | null
  readonly untrustedFields: readonly string[]
}

// Frozen: every answer hands out the same list, so a caller that changed one
// would change what every later answer marks as typed text.
export const EVENT_UNTRUSTED_FIELDS = Object.freeze([
  'title',
  'description',
  'location',
  'details',
] as const)
export const EVENT_RESULT_UNTRUSTED_FIELDS = Object.freeze([
  ...EVENT_UNTRUSTED_FIELDS,
  'checkIn.note',
] as const)
export const SUMMARY_UNTRUSTED_FIELDS = Object.freeze(['title', 'location'] as const)
export const HABIT_UNTRUSTED_FIELDS = Object.freeze(['title'] as const)
export const SERIES_UNTRUSTED_FIELDS = Object.freeze([
  'name',
  'mergedFrom.name',
  'slots.title',
  'variants.title',
] as const)
/** A rating is a date and a number: no typed text. */
export const DAY_RATING_UNTRUSTED_FIELDS = Object.freeze([] as const)

// A zone is any name Intl accepts (`resolveTimeZone`; the `tz` cookie also
// refuses a raw offset), read in any letter case and answered in the spelling
// Intl resolves, so the raw input is never echoed.
const timeZoneSchema = z
  .string()
  .trim()
  .transform((zone, context) => {
    const resolved = resolveTimeZone(zone)
    if (resolved !== null) return resolved
    context.issues.push({ code: 'custom', message: 'Unknown time zone', input: zone })
    return z.NEVER
  })

// `z.iso.date()` is strict `YYYY-MM-DD` and refuses impossible dates (Feb 30).
// The year bound keeps every date, and the day after it, an instant `Date`
// can hold: year 9999 plus a day is not one.
const dateSchema = z.iso.date().refine((date) => {
  const year = Number(date.slice(0, YEAR_DIGITS))
  return year >= MIN_DATE_YEAR && year <= MAX_DATE_YEAR
}, `The year must be from ${MIN_DATE_YEAR} to ${MAX_DATE_YEAR}`)

interface DateRange {
  readonly from: string
  readonly to: string
}

/** Calendar days in the range, both ends included; zero or less when `to` is before `from`. */
function rangeDays({ from, to }: DateRange): number {
  return daysBefore(from, to) + 1
}

// Each list's cursor holds the sort key of the last item answered, and the
// query asks for the rows after it. Its name is checked, so one list's cursor
// is refused by another.
// An instant's year is bounded by what Postgres holds, not by the date range
// a request may ask for: a search hit (and so its cursor) may start in any
// year an event can. Postgres has no year 0, which `z.iso.datetime()` takes:
// such a cursor would fail the query instead of answering INVALID_CURSOR.
const scheduleCursor = cursorSchema('schedule', { startAt: instantSchema, id: z.guid() })
const searchCursor = cursorSchema('search', {
  anchor: instantSchema,
  startAt: instantSchema.nullable(),
  id: z.guid(),
})
const habitsCursor = cursorSchema('habits', { offset: z.int().positive() })
const seriesCursor = cursorSchema('series', { id: z.guid() })
const ratingsCursor = cursorSchema('ratings', { date: dateSchema })

const scheduleSchema = z
  .strictObject({
    from: dateSchema,
    to: dateSchema,
    timeZone: timeZoneSchema.optional(),
    limit: pageLimitSchema,
    cursor: scheduleCursor.optional(),
  })
  .refine((range) => rangeDays(range) >= 1, '`to` must not be before `from`')
  .refine(
    (range) => rangeDays(range) <= MAX_SCHEDULE_DAYS,
    `The range may cover at most ${MAX_SCHEDULE_DAYS} days`,
  )

const searchSchema = z.strictObject({
  // The length is checked before the trim, which would otherwise run first.
  query: z
    .string()
    .max(SEARCH_QUERY_MAX_LENGTH, { abort: true })
    .trim()
    .min(1)
    .refine((query) => !query.includes(NUL), 'The query holds a character that cannot be searched'),
  limit: pageLimitSchema,
  cursor: searchCursor.optional(),
})

const eventIdSchema = z.strictObject({ id: z.guid() })

const habitsSchema = z.strictObject({
  timeZone: timeZoneSchema.optional(),
  limit: pageLimitSchema,
  cursor: habitsCursor.optional(),
})

const seriesSchema = z.strictObject({
  limit: pageLimitSchema,
  cursor: seriesCursor.optional(),
})

const dayRatingsSchema = z
  .strictObject({
    from: dateSchema,
    to: dateSchema,
    limit: pageLimitSchema,
    cursor: ratingsCursor.optional(),
  })
  .refine((range) => rangeDays(range) >= 1, '`to` must not be before `from`')
  .refine(
    (range) => rangeDays(range) <= MAX_DAY_RATING_DAYS,
    `The range may cover at most ${MAX_DAY_RATING_DAYS} days`,
  )

// The event queries select only the columns a result needs, so a sharing or
// colour column never leaves the database on those paths. The one exception
// is `getHabitsFor`: it reads whole series rows through `getSeriesForUser`,
// the query the app shares, and its result is still built key by key.
const EVENT_COLUMNS = {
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
  description: events.description,
  details: events.details,
}

const SUMMARY_COLUMNS = {
  id: events.id,
  title: events.title,
  startAt: events.startAt,
  endAt: events.endAt,
  allDay: events.allDay,
  status: events.status,
  location: events.location,
}

/** The series columns its pattern words are made from. Exported for the write guard. */
export const SERIES_PATTERN_COLUMNS = {
  freq: eventSeries.freq,
  weekdays: eventSeries.weekdays,
  dayOfMonth: eventSeries.dayOfMonth,
  nthOrdinal: eventSeries.nthOrdinal,
  nthWeekday: eventSeries.nthWeekday,
  month: eventSeries.month,
  dayVariants: eventSeries.dayVariants,
  startMinutes: eventSeries.startMinutes,
  slots: eventSeries.slots,
}

/** A tool names a series' times in the 24-hour clock. Exported for the write guard. */
export const MCP_PATTERN_CLOCK = { use24h: true } as const

type EventRow = (typeof events)['$inferSelect']
type McpEventRow = Pick<EventRow, keyof typeof EVENT_COLUMNS>
type McpSummaryRow = Pick<EventRow, keyof typeof SUMMARY_COLUMNS>

/**
 * One stored row as a tool answers it, built key by key with its typed text
 * made safe; `seriesPattern` is its series' words, read by the caller (null
 * for a one-off). Exported for the MCP write tools, which answer the row a
 * write returned without reading it again.
 */
export function toMcpEvent(row: McpEventRow, seriesPattern: string | null): McpEvent {
  return {
    id: row.id,
    title: sanitizeUntrusted(row.title, UNTRUSTED_TITLE_MAX),
    startAt: row.startAt?.toISOString() ?? null,
    endAt: row.endAt?.toISOString() ?? null,
    allDay: row.allDay,
    status: row.status,
    fixed: row.fixed,
    tracked: row.tracked,
    seriesId: row.seriesId,
    seriesPattern,
    location: sanitizeUntrustedOrNull(row.location, UNTRUSTED_LOCATION_MAX),
    description: sanitizeUntrustedMultilineOrNull(row.description, UNTRUSTED_DESCRIPTION_MAX),
    details: summarizeStoredDetails(row.details, MAX_DETAIL_LINES_PER_EVENT).map((line) =>
      sanitizeUntrusted(line, UNTRUSTED_DETAIL_MAX),
    ),
  }
}

function toMcpEventSummary(row: McpSummaryRow): McpEventSummary {
  return {
    id: row.id,
    title: sanitizeUntrusted(row.title, UNTRUSTED_TITLE_MAX),
    startAt: row.startAt?.toISOString() ?? null,
    endAt: row.endAt?.toISOString() ?? null,
    allDay: row.allDay,
    status: row.status,
    location: sanitizeUntrustedOrNull(row.location, UNTRUSTED_LOCATION_MAX),
  }
}

/** The user's stored zone; UTC when the row is gone or holds a name Intl does not accept. */
async function storedTimeZone(userId: string): Promise<string> {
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
async function guarded<T>(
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

/**
 * The pattern words of `userId`'s series among `seriesIds`, by id, in one
 * owner-bound query; none when no id is given. A series that is not theirs
 * is never read, so an event naming one answers no words.
 */
async function seriesPatterns(
  userId: string,
  seriesIds: readonly (string | null)[],
): Promise<ReadonlyMap<string, string>> {
  const ids = [...new Set(seriesIds.filter((id) => id !== null))]
  if (ids.length === 0) return new Map()
  const rows = await db
    .select({ id: eventSeries.id, ...SERIES_PATTERN_COLUMNS })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, ids)))
  return new Map(rows.map((row) => [row.id, describeSeriesPattern(row, MCP_PATTERN_CLOCK)]))
}

/** Each row as a tool answers it, with its series' words read in one query. */
async function toMcpEvents(userId: string, rows: readonly McpEventRow[]): Promise<McpEvent[]> {
  const patterns = await seriesPatterns(
    userId,
    rows.map((row) => row.seriesId),
  )
  return rows.map((row) => toMcpEvent(row, patternOf(patterns, row.seriesId)))
}

function patternOf(patterns: ReadonlyMap<string, string>, seriesId: string | null): string | null {
  return seriesId === null ? null : (patterns.get(seriesId) ?? null)
}

/** The rows after (`startAt`, `id`) in start-then-id order. */
function afterStart(startAt: Date, id: string): SQL | undefined {
  return or(gt(events.startAt, startAt), and(eq(events.startAt, startAt), gt(events.id, id)))
}

/**
 * `userId`'s timed events that start on the local dates `from` to `to` (both
 * included, at most `MAX_SCHEDULE_DAYS`), in start order, ties by id. The
 * dates are read in `timeZone` when given, else in the user's stored zone;
 * the zone changes how dates are read and nothing else. One page: at most
 * `limit`, after `cursor` when given.
 */
export async function getScheduleFor(
  userId: string,
  input: unknown,
): Promise<ReadResult<McpSchedule>> {
  const parsed = scheduleSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { from, to, limit, cursor } = parsed.data

  return guarded('getScheduleFor', userId, async () => {
    const timeZone = parsed.data.timeZone ?? (await storedTimeZone(userId))
    // The id breaks a tie between equal starts, so a page ends at the same place every time.
    const rows = await db
      .select(EVENT_COLUMNS)
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          gte(events.startAt, zonedMidnight(from, timeZone)),
          lt(events.startAt, zonedMidnight(shiftDate(to, 1), timeZone)),
          cursor === undefined ? undefined : afterStart(new Date(cursor.startAt), cursor.id),
        ),
      )
      .orderBy(asc(events.startAt), asc(events.id))
      .limit(limit + NEXT_PAGE_PROBE_ROWS)
    const page = await toMcpEvents(userId, rows.slice(0, limit))
    return {
      data: fitPage(
        page,
        rows.length > limit,
        // Every event in a schedule has a start: the range is on `startAt`.
        (last) => encodeCursor('schedule', { startAt: last.startAt, id: last.id }),
        (kept, nextCursor) => ({
          timeZone,
          events: kept,
          nextCursor,
          untrustedFields: EVENT_UNTRUSTED_FIELDS,
        }),
      ),
    }
  })
}

/**
 * The search hits after `after`, in the search order read at `anchor`:
 * upcoming hits by start, then past hits latest first, then undated ones,
 * each tie by id.
 */
function afterSearchHit(
  anchor: Date,
  after: { readonly startAt: string | null; readonly id: string },
): SQL | undefined {
  const undated = isNull(events.startAt)
  if (after.startAt === null) return and(undated, gt(events.id, after.id))
  const startAt = new Date(after.startAt)
  // An upcoming hit: the later upcoming ones, then every past and undated one.
  if (startAt >= anchor)
    return or(afterStart(startAt, after.id), lt(events.startAt, anchor), undated)
  // A past hit: the earlier past ones (the nearest past comes first), then every undated one.
  return or(
    lt(events.startAt, startAt),
    and(eq(events.startAt, startAt), gt(events.id, after.id)),
    undated,
  )
}

/**
 * `userId`'s events whose title, description or location contains `query`
 * (case-insensitive; `%` and `_` are plain characters), nearest upcoming
 * first, the same match and order as the app's global search, ties by id.
 * One page: at most `limit`, after `cursor` when given. "Upcoming" is read
 * at the moment of the first page, which every later cursor carries, so the
 * pages of one search are one list however long the caller takes.
 */
export async function searchEventsFor(
  userId: string,
  input: unknown,
): Promise<ReadResult<McpSearchResults>> {
  const parsed = searchSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { query, limit, cursor } = parsed.data
  const pattern = `%${escapeLikePattern(query)}%`
  const anchor = cursor === undefined ? new Date() : new Date(cursor.anchor)

  return guarded('searchEventsFor', userId, async () => {
    const rows = await db
      .select(SUMMARY_COLUMNS)
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          or(
            ilike(events.title, pattern),
            ilike(events.description, pattern),
            ilike(events.location, pattern),
          ),
          cursor === undefined ? undefined : afterSearchHit(anchor, cursor),
        ),
      )
      .orderBy(
        sql`${events.startAt} IS NULL`,
        sql`${events.startAt} < ${anchor}`,
        sql`ABS(EXTRACT(EPOCH FROM (${events.startAt} - ${anchor})))`,
        asc(events.id),
      )
      .limit(limit + NEXT_PAGE_PROBE_ROWS)
    return {
      data: fitPage(
        rows.slice(0, limit).map(toMcpEventSummary),
        rows.length > limit,
        (last) =>
          encodeCursor('search', {
            anchor: anchor.toISOString(),
            startAt: last.startAt,
            id: last.id,
          }),
        (kept, nextCursor) => ({
          events: kept,
          nextCursor,
          untrustedFields: SUMMARY_UNTRUSTED_FIELDS,
        }),
      ),
    }
  })
}

/** `userId`'s check-in for one of their events, or null (also when the stored results no longer parse). */
async function checkInFor(userId: string, eventId: string): Promise<McpCheckIn | null> {
  const [row] = await db
    .select({ id: checkIns.id, routeId: checkIns.routeId, results: checkIns.results })
    .from(checkIns)
    .where(and(eq(checkIns.userId, userId), eq(checkIns.eventId, eventId)))
    .limit(SINGLE_ROW_LIMIT)
  if (row === undefined) return null

  const results = checkInResultsSchema.safeParse(row.results)
  if (!results.success) {
    reportMessage(`Invalid check-in results on check-in ${row.id}`)
    return null
  }
  const whole = readWholeEventCheckIn(row.routeId, results.data)
  if (whole === null) return { answer: sessionAnswer(results.data), note: '' }
  return { answer: whole.answer, note: sanitizeUntrustedMultiline(whole.note, UNTRUSTED_NOTE_MAX) }
}

/**
 * One of `userId`'s events with its check-in. An id that belongs to someone
 * else answers `Not found`, exactly as a missing id does, and its check-in is
 * never looked up.
 */
export async function getEventFor(
  userId: string,
  input: unknown,
): Promise<ReadResult<McpEventResult>> {
  const parsed = eventIdSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id } = parsed.data

  return guarded<McpEventResult>('getEventFor', userId, async () => {
    const [row] = await db
      .select(EVENT_COLUMNS)
      .from(events)
      .where(and(eq(events.id, id), eq(events.userId, userId)))
      .limit(SINGLE_ROW_LIMIT)
    if (row === undefined) return { error: NOT_FOUND }

    const [event] = await toMcpEvents(userId, [row])
    const checkIn = await checkInFor(userId, id)
    return {
      data: {
        event: { ...event!, checkIn },
        untrustedFields: EVENT_RESULT_UNTRUSTED_FIELDS,
      },
    }
  })
}

/**
 * `userId`'s habits (tracked series) with this week's count and the next
 * session, the same numbers Cy's getHabits reports. "This week" is the week
 * in `timeZone` when given, else in the user's stored zone, else in UTC; the
 * answer names the zone it used. Any other key is refused. Occurrences are
 * loaded from the start of that week on: the count and the next session need
 * nothing earlier. One page: at most `limit`, in title order with ties by
 * id, after `cursor` when given.
 *
 * Paged in memory, after the shared sort: `getSeriesForUser` is the query the
 * app shares and has no order, and the title order is `listTrackedSeries`' own
 * (`localeCompare`), which SQL cannot repeat. A person's series are few. The
 * cursor is the count already answered, so a habit added or removed between
 * two pages can shift the rest by one.
 */
export async function getHabitsFor(
  userId: string,
  input: unknown = {},
): Promise<ReadResult<McpHabits>> {
  const parsed = habitsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { limit, cursor } = parsed.data
  const offset = cursor?.offset ?? 0

  return guarded('getHabitsFor', userId, async () => {
    const timeZone = parsed.data.timeZone ?? (await storedTimeZone(userId))
    const now = new Date()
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
    const listed = listTrackedSeries(byId, occurrences, now, timeZone)
    const habits = listed.slice(offset, offset + limit).map((habit) => {
      const summary = toHabitToolSummary(habit)
      return {
        id: summary.id,
        title: sanitizeUntrusted(summary.title, UNTRUSTED_TITLE_MAX),
        pattern: summary.pattern,
        weeklyTarget: summary.weeklyTarget,
        completedThisWeek: summary.completedThisWeek,
        nextEventAt: summary.nextEventAt,
      }
    })
    return {
      data: fitPage(
        habits,
        listed.length > offset + limit,
        (_last, count) => encodeCursor('habits', { offset: offset + count }),
        (kept, nextCursor) => ({
          timeZone,
          habits: kept,
          nextCursor,
          untrustedFields: HABIT_UNTRUSTED_FIELDS,
        }),
      ),
    }
  })
}

/** A series' times of the day as a tool answers them, its own first. */
function toMcpSeriesSlots(
  series: Pick<(typeof eventSeries)['$inferSelect'], 'startMinutes' | 'durationMin' | 'slots'>,
): McpSeriesSlot[] {
  const { startMinutes, durationMin } = series
  const own: SeriesSlot = { slot: BASE_SLOT, startMinutes, durationMin }
  return [own, ...series.slots].map((slot) => ({
    slot: slot.slot,
    title: slot.title === undefined ? null : sanitizeUntrusted(slot.title, UNTRUSTED_TITLE_MAX),
    time: minutesToTimeString(slot.startMinutes),
    durationMin: slot.durationMin,
    weekdays: slot.weekdays ?? null,
  }))
}

/** A series' per-weekday takes as a tool answers them, the title made safe. */
function toMcpSeriesVariants(
  variants: (typeof eventSeries)['$inferSelect']['dayVariants'],
): McpSeriesVariant[] {
  return variants.map((variant) => ({
    weekday: variant.weekday,
    slot: variant.slot ?? BASE_SLOT,
    title:
      variant.title === undefined ? null : sanitizeUntrusted(variant.title, UNTRUSTED_TITLE_MAX),
    time: variant.startMinutes === undefined ? null : minutesToTimeString(variant.startMinutes),
  }))
}

/**
 * `userId`'s series, each with its pattern in words, its occurrence count,
 * its next occurrence (the first that starts now or later), the series
 * merged into it, its times of the day and its per-weekday variants. A series merged into another
 * is listed only under that one, in `mergedFrom`, and its events (its past,
 * and any upcoming one done or checked in that stayed) count under the series
 * it went into, at any depth (cybond-specs#57). One page: at most `limit`, in
 * id order (stable, not meaningful), after `cursor` when given. Three queries
 * a page whatever it holds, each owner-bound: the series, then every series
 * of the caller's merged into another, then the occurrences of the page's
 * families counted per series.
 */
export async function listSeriesFor(
  userId: string,
  input: unknown = {},
): Promise<ReadResult<McpSeriesList>> {
  const parsed = seriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { limit, cursor } = parsed.data

  return guarded('listSeriesFor', userId, async () => {
    const rows = await db
      .select({
        id: eventSeries.id,
        title: eventSeries.title,
        tracked: eventSeries.tracked,
        durationMin: eventSeries.durationMin,
        ...SERIES_PATTERN_COLUMNS,
      })
      .from(eventSeries)
      .where(
        and(
          eq(eventSeries.userId, userId),
          isNull(eventSeries.mergedIntoId),
          cursor === undefined ? undefined : gt(eventSeries.id, cursor.id),
        ),
      )
      .orderBy(asc(eventSeries.id))
      .limit(limit + NEXT_PAGE_PROBE_ROWS)
    const page = rows.slice(0, limit)
    const ids = page.map((row) => row.id)
    const now = new Date()
    const merged =
      ids.length === 0
        ? []
        : await db
            .select({
              id: eventSeries.id,
              title: eventSeries.title,
              mergedIntoId: eventSeries.mergedIntoId,
            })
            .from(eventSeries)
            .where(and(eq(eventSeries.userId, userId), isNotNull(eventSeries.mergedIntoId)))
            .orderBy(asc(eventSeries.id))
    const rootOf = mergeRoots([...page, ...merged])
    const pageIds = new Set(ids)
    const sources = merged.filter((source) => pageIds.has(rootOf.get(source.id)!))
    const occurrences =
      ids.length === 0
        ? []
        : await db
            .select({
              seriesId: events.seriesId,
              count: count(),
              next: sql<Date | null>`min(${events.startAt}) filter (where ${events.startAt} >= ${now})`.mapWith(
                events.startAt,
              ),
            })
            .from(events)
            .where(
              and(
                eq(events.userId, userId),
                inArray(events.seriesId, [...ids, ...sources.map((source) => source.id)]),
              ),
            )
            .groupBy(events.seriesId)
    const series = page.map((row): McpSeries => {
      const family = occurrences.filter((group) => rootOf.get(group.seriesId!) === row.id)
      const nexts = family.flatMap((group) => (group.next === null ? [] : [group.next.getTime()]))
      return {
        id: row.id,
        name: sanitizeUntrusted(row.title, UNTRUSTED_TITLE_MAX),
        pattern: describeSeriesPattern(row, MCP_PATTERN_CLOCK),
        tracked: row.tracked,
        nextOccurrence: nexts.length === 0 ? null : new Date(Math.min(...nexts)).toISOString(),
        occurrenceCount: family.reduce((total, group) => total + group.count, 0),
        mergedFrom: sources
          .filter((source) => source.mergedIntoId === row.id)
          .map((source) => ({
            id: source.id,
            name: sanitizeUntrusted(source.title, UNTRUSTED_TITLE_MAX),
          })),
        slots: toMcpSeriesSlots(row),
        variants: toMcpSeriesVariants(row.dayVariants),
      }
    })
    return {
      data: fitPage(
        series,
        rows.length > limit,
        (last) => encodeCursor('series', { id: last.id }),
        (kept, nextCursor) => ({
          series: kept,
          nextCursor,
          untrustedFields: SERIES_UNTRUSTED_FIELDS,
        }),
      ),
    }
  })
}

/**
 * `userId`'s day ratings for the local dates `from` to `to` (both included,
 * at most `MAX_DAY_RATING_DAYS`), oldest first. One page: at most `limit`,
 * after `cursor` when given (a date: a person has one rating a day). Owner
 * data: it is returned only to its owner and never goes to Cy.
 */
export async function getDayRatingsFor(
  userId: string,
  input: unknown,
): Promise<ReadResult<McpDayRatings>> {
  const parsed = dayRatingsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { from, to, limit, cursor } = parsed.data

  return guarded('getDayRatingsFor', userId, async () => {
    const rows = await db
      .select({ date: dayRatings.date, rating: dayRatings.rating })
      .from(dayRatings)
      .where(
        and(
          eq(dayRatings.userId, userId),
          gte(dayRatings.date, from),
          lte(dayRatings.date, to),
          cursor === undefined ? undefined : gt(dayRatings.date, cursor.date),
        ),
      )
      .orderBy(asc(dayRatings.date))
      .limit(limit + NEXT_PAGE_PROBE_ROWS)
    return {
      data: fitPage(
        rows.slice(0, limit).map((row) => ({ date: row.date, rating: row.rating })),
        rows.length > limit,
        (last) => encodeCursor('ratings', { date: last.date }),
        (kept, nextCursor) => ({
          ratings: kept,
          nextCursor,
          untrustedFields: DAY_RATING_UNTRUSTED_FIELDS,
        }),
      ),
    }
  })
}
