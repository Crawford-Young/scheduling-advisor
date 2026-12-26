// Outlook import (cybond-specs#62): reads Microsoft Graph's events and
// calendars into the Google shapes the import planner already takes, so one
// planner serves both providers. Pure: no auth, no db, no network. A rule that
// cannot be written exactly becomes a line the Google mapper refuses, and the
// planner imports that series' expanded instances instead. Never approximate.
import { createHash } from 'node:crypto'
import type { calendar_v3 } from 'googleapis'
import { z } from 'zod'
import { mapGoogleRecurrence } from '@/lib/google-rrule'
import { meetingUidOf } from '@/lib/outlook-uid'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { ianaZoneOf } from '@/lib/windows-time-zones'

type ImportedEvent = calendar_v3.Schema$Event
type ImportedCalendar = calendar_v3.Schema$CalendarListEntry

const text = z.string().nullish()
const dateTimeSchema = z.object({ dateTime: z.string(), timeZone: z.string() })

const recurrenceSchema = z.object({
  pattern: z.object({
    type: text,
    interval: z.number().nullish(),
    month: z.number().nullish(),
    dayOfMonth: z.number().nullish(),
    daysOfWeek: z.array(z.string()).nullish(),
    firstDayOfWeek: text,
    index: text,
  }),
  range: z.object({
    type: text,
    startDate: text,
    endDate: text,
    recurrenceTimeZone: text,
    numberOfOccurrences: z.number().nullish(),
  }),
})
export type OutlookRecurrence = z.infer<typeof recurrenceSchema>

/** The slice of a Graph `event` the import selects. */
export const outlookEventSchema = z.object({
  id: z.string().min(1),
  '@odata.etag': text,
  changeKey: text,
  type: z.enum(['singleInstance', 'occurrence', 'exception', 'seriesMaster']),
  iCalUId: text,
  originalStart: text,
  originalStartTimeZone: text,
  isAllDay: z.boolean(),
  isCancelled: z.boolean().nullish(),
  sensitivity: text,
  subject: text,
  bodyPreview: text,
  location: z.object({ displayName: text }).nullish(),
  start: dateTimeSchema,
  end: dateTimeSchema,
  recurrence: recurrenceSchema.nullish(),
})
export type OutlookEvent = z.infer<typeof outlookEventSchema>

/** `$select` for every event read. Guests, the organizer, the body and meeting links are never asked for. */
export const OUTLOOK_EVENT_SELECT = Object.keys(outlookEventSchema.shape)
  .filter((field) => !field.startsWith('@'))
  .join(',')

/** What a master's own read adds: its moved and its deleted occurrences. */
export interface OutlookSeriesChanges {
  readonly exceptions: readonly OutlookEvent[]
  /** `occurrenceId`s, or null when Graph did not answer with the field. */
  readonly cancelled: readonly string[] | null
}

export const outlookCalendarSchema = z.object({
  id: z.string().min(1),
  name: text,
  hexColor: text,
  canEdit: z.boolean().nullish(),
  isDefaultCalendar: z.boolean().nullish(),
})
export type OutlookCalendar = z.infer<typeof outlookCalendarSchema>

export const OUTLOOK_CALENDAR_SELECT = Object.keys(outlookCalendarSchema.shape).join(',')

const UTC = 'UTC'
const DATE_LENGTH = 'YYYY-MM-DD'.length
const MS_PER_DAY = 86_400_000
/** Past the end of a local date in every zone: the day itself, and up to 12 hours west of UTC. */
const LOCAL_DATE_MARGIN_MS = 2 * MS_PER_DAY
/** The longest each pattern waits between two occurrences, at an interval of one. */
const PERIOD_DAYS: ReadonlyMap<string, number> = new Map([
  ['daily', 1],
  ['weekly', 7],
  ['absoluteMonthly', 31],
  ['relativeMonthly', 35],
  ['absoluteYearly', 366],
  ['relativeYearly', 371],
])
/** Graph's zoneless wall clock, with up to seven digits of fraction. */
const GRAPH_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?$/
const MIDNIGHT = 'T00:00:00.000Z'
/** An `occurrenceId` ends in its occurrence's original date. */
const OCCURRENCE_DATE = /\.(\d{4})-(\d{2})-(\d{2})$/
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/
/** A rule the Google mapper refuses, so the series falls back to its instances. */
const UNREADABLE_RULE = 'RRULE:FREQ=UNREADABLE'
/** No zone the mapper accepts: the series falls back rather than take the calendar's. */
const UNKNOWN_ZONE = 'unknown'
/** Quoted like Graph's own etags, so it never equals one of the planner's bare markers. */
const CANCELLED_ETAG = '"cancelled"'

const DAY_CODES: Readonly<Record<string, string>> = {
  sunday: 'SU',
  monday: 'MO',
  tuesday: 'TU',
  wednesday: 'WE',
  thursday: 'TH',
  friday: 'FR',
  saturday: 'SA',
}
const INDEX_ORDINALS: Readonly<Record<string, number>> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  last: -1,
}

/** An answer the mapping cannot read: the caller aborts the run, never drops the event. */
export class OutlookShapeError extends Error {
  override readonly name = 'OutlookShapeError'
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0')
}

/** A Graph time as an ISO instant. Every read asks for UTC, so any other zone is a fault. */
function instantOf(value: { readonly dateTime: string; readonly timeZone: string }): string {
  const match = GRAPH_TIME.exec(value.dateTime)
  if (!match || value.timeZone !== UTC) throw new OutlookShapeError('Unreadable Outlook time')
  return isoOf(`${match[1]}Z`)
}

function isoOf(value: string): string {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) throw new OutlookShapeError('Unreadable Outlook time')
  return at.toISOString()
}

/** An all-day event comes back as midnight to midnight: its dates, the end one exclusive. */
function boundOf(value: OutlookEvent['start'], allDay: boolean): calendar_v3.Schema$EventDateTime {
  const instant = instantOf(value)
  if (!allDay) return { dateTime: instant }
  // Any other hour is a date shifted by a zone: cutting the time off could name the day before.
  if (!instant.endsWith(MIDNIGHT)) throw new OutlookShapeError('Outlook all-day event off midnight')
  return { date: instant.slice(0, DATE_LENGTH) }
}

/**
 * The IANA zone a series repeats in. Null when it cannot be read, or when the
 * rule and the event name different ones: which is right is not known.
 */
function seriesZoneOf(event: OutlookEvent): string | null {
  const names = [event.recurrence?.range.recurrenceTimeZone, event.originalStartTimeZone]
  const zones = new Set(names.filter(Boolean).map(ianaZoneOf))
  return zones.size === 1 ? [...zones][0]! : null
}

/** The local date of `instant` in `zone`, YYYY-MM-DD. */
function localDateOf(instant: string, zone: string): string {
  const { year, month, day } = zonedWallClock(zone, new Date(instant))
  return `${pad(year, 4)}-${pad(month + 1, 2)}-${pad(day, 2)}`
}

function dayCodesOf(days: readonly string[] | null | undefined): string[] | null {
  const codes = (days ?? []).map((day) => DAY_CODES[day.toLowerCase()])
  return codes.length > 0 && codes.every((code) => code !== undefined) ? codes : null
}

/** `BYDAY` for "the second Tuesday"; several days mean the nth day among them (`BYSETPOS`). */
function relativeParts(pattern: OutlookRecurrence['pattern']): string[] | null {
  const days = dayCodesOf(pattern.daysOfWeek)
  // Graph leaves the index out when it is its default, the first.
  const ordinal = INDEX_ORDINALS[pattern.index ?? 'first']
  if (days === null || ordinal === undefined) return null
  return days.length === 1
    ? [`BYDAY=${ordinal}${days[0]}`]
    : [`BYDAY=${days.join(',')}`, `BYSETPOS=${ordinal}`]
}

function patternParts(pattern: OutlookRecurrence['pattern']): string[] | null {
  const { dayOfMonth, month } = pattern
  switch (pattern.type) {
    case 'daily':
      return ['FREQ=DAILY']
    case 'weekly': {
      const days = dayCodesOf(pattern.daysOfWeek)
      return days && ['FREQ=WEEKLY', `BYDAY=${days.join(',')}`]
    }
    case 'absoluteMonthly':
      return dayOfMonth ? ['FREQ=MONTHLY', `BYMONTHDAY=${dayOfMonth}`] : null
    case 'relativeMonthly': {
      const parts = relativeParts(pattern)
      return parts && ['FREQ=MONTHLY', ...parts]
    }
    case 'absoluteYearly':
      return dayOfMonth && month
        ? ['FREQ=YEARLY', `BYMONTH=${month}`, `BYMONTHDAY=${dayOfMonth}`]
        : null
    case 'relativeYearly': {
      const parts = relativeParts(pattern)
      return parts && month ? ['FREQ=YEARLY', `BYMONTH=${month}`, ...parts] : null
    }
    default:
      return null
  }
}

/** The rule's end: none, a last local date (inclusive), or a count from the start. */
function rangeParts(range: OutlookRecurrence['range']): string[] | null {
  switch (range.type) {
    case 'noEnd':
      return []
    case 'endDate':
      return range.endDate && LOCAL_DATE.test(range.endDate)
        ? [`UNTIL=${range.endDate.replaceAll('-', '')}`]
        : null
    case 'numbered':
      return range.numberOfOccurrences ? [`COUNT=${range.numberOfOccurrences}`] : null
    default:
      return null
  }
}

/** A Graph recurrence as an RRULE line, or one the mapper refuses when any part is unreadable. */
export function outlookRuleOf({ pattern, range }: OutlookRecurrence): string {
  const parts = patternParts(pattern)
  const end = rangeParts(range)
  const interval = pattern.interval
  if (parts === null || end === null || !interval) return UNREADABLE_RULE
  return `RRULE:${[...parts, `INTERVAL=${interval}`, ...end].join(';')}`
}

/** Google's id form for one occurrence, which the planner also writes itself. */
function occurrenceIdOf(masterId: string, original: calendar_v3.Schema$EventDateTime): string {
  const at = (original.date ?? original.dateTime!).replaceAll(/[-:]|\.\d{3}/g, '')
  return `${masterId}_${at}`
}

const OCCURRENCE_ID = /^(.+)_(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/

export interface OutlookOccurrenceRef {
  readonly masterId: string
  /** The occurrence's original start; an all-day one's midnight UTC. */
  readonly originalAt: Date
}

/** Reads an id `occurrenceIdOf` wrote, or null for an event's own id. */
export function outlookOccurrenceRef(id: string): OutlookOccurrenceRef | null {
  const match = OCCURRENCE_ID.exec(id)
  if (!match) return null
  const [, masterId, year, month, day, hour = '00', minute = '00', second = '00'] = match
  const originalAt = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`)
  return Number.isNaN(originalAt.getTime()) ? null : { masterId: masterId!, originalAt }
}

/** An occurrence's original start, in the form its series has (a date when that is all-day). */
function originalStartOf(
  event: OutlookEvent,
  seriesAllDay: boolean,
): calendar_v3.Schema$EventDateTime {
  if (!event.originalStart) throw new OutlookShapeError('Outlook occurrence without its start')
  const instant = isoOf(event.originalStart)
  if (!seriesAllDay) return { dateTime: instant }
  // Midnight UTC is already the date; any other hour is local midnight as an instant.
  const zone = instant.endsWith(MIDNIGHT) ? null : ianaZoneOf(event.originalStartTimeZone)
  return { date: zone ? localDateOf(instant, zone) : instant.slice(0, DATE_LENGTH) }
}

/** What tells the import an event changed. A constant would hide every later edit. */
function etagOf(event: OutlookEvent): string {
  if (event['@odata.etag']) return event['@odata.etag']
  if (!event.changeKey) throw new OutlookShapeError('Outlook event without a version')
  return `"${event.changeKey}"`
}

/** Outlook's own flag: `normal`, or `personal`, `private` or `confidential`, which all stay private. */
const OPEN_SENSITIVITY = 'normal'

function fieldsOf(event: OutlookEvent): ImportedEvent {
  return {
    ...((event.sensitivity ?? OPEN_SENSITIVITY) !== OPEN_SENSITIVITY && { visibility: 'private' }),
    id: event.id,
    etag: etagOf(event),
    status: event.isCancelled ? 'cancelled' : 'confirmed',
    iCalUID: meetingUidOf(event.iCalUId, event.type === 'singleInstance'),
    summary: event.subject,
    description: event.bodyPreview,
    location: event.location?.displayName,
    start: boundOf(event.start, event.isAllDay),
    end: boundOf(event.end, event.isAllDay),
  }
}

export function importedOneOff(event: OutlookEvent): ImportedEvent {
  return fieldsOf(event)
}

/** What a full list from `from` on holds of a one-off: nothing once it has ended. */
export function importedOneOffSince(event: OutlookEvent, from: Date): ImportedEvent[] {
  const item = importedOneOff(event)
  return msOf(item.end!) >= from.getTime() ? [item] : []
}

/**
 * One occurrence or exception of `master`, the series it was read from. Named
 * by that master's own id, so it always belongs to the series beside it.
 */
export function importedOccurrence(
  event: OutlookEvent,
  master: Pick<OutlookEvent, 'id' | 'isAllDay'>,
): ImportedEvent {
  const originalStartTime = originalStartOf(event, master.isAllDay)
  return {
    ...fieldsOf(event),
    id: occurrenceIdOf(master.id, originalStartTime),
    recurringEventId: master.id,
    originalStartTime,
  }
}

/**
 * The original start a deleted occurrence had: its id's date at the series' own
 * local time. Null when the id does not end in a real date.
 */
function cancelledStart(
  occurrenceId: string,
  master: OutlookEvent,
  zone: string | null,
): calendar_v3.Schema$EventDateTime | null {
  const match = OCCURRENCE_DATE.exec(occurrenceId)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])]
  if (new Date(Date.UTC(year, month, day)).getUTCDate() !== day) return null
  if (master.isAllDay) return { date: match[0].slice(1) }
  if (zone === null) return null
  const { hour, minute, second } = zonedWallClock(zone, new Date(instantOf(master.start)))
  return {
    dateTime: wallClockToUtc(zone, year, month, day, hour, minute, second, 0).toISOString(),
  }
}

/** Changes with the deleted occurrences, so a fallback series expands again when one goes. */
function etagWith(etag: string, cancelled: readonly string[] | null): string {
  const digest = createHash('sha256').update(JSON.stringify(cancelled)).digest('base64url')
  return `${etag}+${digest}`
}

/**
 * A series master with its moved and deleted occurrences, as Google lists them:
 * the master, then one item each. When the deleted ones cannot be read the
 * master carries a refused rule instead, and its etag follows the raw list.
 */
export function importedSeries(
  master: OutlookEvent,
  { exceptions, cancelled }: OutlookSeriesChanges,
): ImportedEvent[] {
  if (!master.recurrence) throw new OutlookShapeError('Outlook series without its rule')
  const zone = seriesZoneOf(master)
  const fields = fieldsOf(master)
  const starts = cancelled?.map((id) => cancelledStart(id, master, zone)) ?? [null]
  const gone = starts.filter((start) => start !== null)
  const cancelledReadable = gone.length === starts.length
  const startsOnItsDate =
    zone === null ||
    master.isAllDay ||
    localDateOf(fields.start!.dateTime!, zone) === master.recurrence.range.startDate
  const exact = cancelledReadable && startsOnItsDate
  return [
    {
      ...fields,
      etag: cancelledReadable ? fields.etag : etagWith(fields.etag!, cancelled),
      start: { ...fields.start, timeZone: zone ?? UNKNOWN_ZONE },
      recurrence: [exact ? outlookRuleOf(master.recurrence) : UNREADABLE_RULE],
    },
    ...exceptions.map((event) => importedOccurrence(event, master)),
    ...gone.map((originalStartTime) => ({
      id: occurrenceIdOf(master.id, originalStartTime),
      etag: CANCELLED_ETAG,
      status: 'cancelled',
      iCalUID: fields.iCalUID,
      recurringEventId: master.id,
      originalStartTime,
    })),
  ]
}

const msOf = (at: calendar_v3.Schema$EventDateTime): number => Date.parse(at.dateTime ?? at.date!)

/**
 * An instant by which the last occurrence of `series` (`master` as imported) is
 * surely over. Null when it has no end, or none that can be read. A count the
 * mapper cannot place is given its longest possible run: Outlook moves a date a
 * month lacks to that month's last day, so no period is skipped.
 */
function seriesOverBy(master: OutlookEvent, series: ImportedEvent): number | null {
  const length = msOf(series.end!) - msOf(series.start!)
  const { pattern, range } = master.recurrence!
  const { type, endDate, numberOfOccurrences } = range
  if (type === 'endDate') return Date.parse(endDate ?? '') + LOCAL_DATE_MARGIN_MS + length
  const mapping = mapGoogleRecurrence(series, UTC)
  if (mapping.kind === 'series') {
    const { until } = mapping.series
    return until && until.getTime() + length
  }
  const period = PERIOD_DAYS.get(pattern.type ?? '')
  if (type !== 'numbered' || !numberOfOccurrences || !pattern.interval || !period) return null
  const longestRun = numberOfOccurrences * pattern.interval * period * MS_PER_DAY
  return msOf(series.start!) + longestRun + length
}

/**
 * What a full list from `from` on holds of a series, as Google's does: nothing
 * once it is over, and no occurrence that was, and is, before it. A series that
 * is over stays while a moved occurrence of it is not. In doubt, it stays.
 */
export function importedSeriesSince(
  master: OutlookEvent,
  changes: OutlookSeriesChanges,
  from: Date,
): ImportedEvent[] {
  const [series, ...children] = importedSeries(master, changes)
  const recent = children.filter(({ originalStartTime, end }) =>
    [originalStartTime!, end].some((at) => at && msOf(at) >= from.getTime()),
  )
  const overBy = seriesOverBy(master, series!)
  const over = overBy !== null && overBy < from.getTime()
  return over && recent.length === 0 ? [] : [series!, ...recent]
}

/**
 * A calendar as Google lists one. Its zone stays null: Graph keeps it in the
 * mailbox settings, which need a permission the import does not ask for.
 */
export function importedCalendar(calendar: OutlookCalendar): ImportedCalendar {
  const primary = calendar.isDefaultCalendar === true
  return {
    id: calendar.id,
    summary: calendar.name,
    primary,
    accessRole: primary ? 'owner' : calendar.canEdit ? 'writer' : 'reader',
    backgroundColor: calendar.hexColor || null,
  }
}
