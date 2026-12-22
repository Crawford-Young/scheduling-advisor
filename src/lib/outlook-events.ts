// Outlook import (cybond-specs#62): reads Microsoft Graph's events and
// calendars into the Google shapes the import planner already takes, so one
// planner serves both providers. Pure: no auth, no db, no network. A rule that
// cannot be written exactly becomes a line the Google mapper refuses, and the
// planner imports that series' expanded instances instead. Never approximate.
import { createHash } from 'node:crypto'
import type { calendar_v3 } from 'googleapis'
import { z } from 'zod'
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
  seriesMasterId: text,
  originalStart: text,
  originalStartTimeZone: text,
  isAllDay: z.boolean(),
  isCancelled: z.boolean().nullish(),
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
  return allDay ? { date: instant.slice(0, DATE_LENGTH) } : { dateTime: instant }
}

/** The zone name a series repeats in, IANA when it can be read. */
function seriesZoneOf(event: OutlookEvent): string | null {
  return ianaZoneOf(event.recurrence?.range.recurrenceTimeZone || event.originalStartTimeZone)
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

function fieldsOf(event: OutlookEvent): ImportedEvent {
  return {
    id: event.id,
    etag: event['@odata.etag'] || `"${event.changeKey ?? ''}"`,
    status: event.isCancelled ? 'cancelled' : 'confirmed',
    iCalUID: meetingUidOf(event.iCalUId),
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

/** One occurrence or exception of a series. */
export function importedOccurrence(event: OutlookEvent, seriesAllDay: boolean): ImportedEvent {
  if (!event.seriesMasterId) throw new OutlookShapeError('Outlook occurrence without its series')
  const originalStartTime = originalStartOf(event, seriesAllDay)
  return {
    ...fieldsOf(event),
    id: occurrenceIdOf(event.seriesMasterId, originalStartTime),
    recurringEventId: event.seriesMasterId,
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
    ...exceptions.map((event) => importedOccurrence(event, master.isAllDay)),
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
