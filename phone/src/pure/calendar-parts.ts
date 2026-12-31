// The parts of events on each day of a calendar, placed by the wall clock of one time zone, and
// the words for them. A day is always 24 hours tall here: on the days the clocks change, an event
// stands where the clock on the wall says it does.

import { yearOf } from './calendar'
import { allDayDates, formatDayLabel, zonedTime } from './days'
import { formatTime, formatTimeRange, formatUntil } from './event-time'
import type { ScheduleEvent } from './types'

export const MINUTES_PER_HOUR = 60
export const MINUTES_PER_DAY = 1440
const MS_PER_DAY = 86_400_000
const ALL_DAY = 'all day'
/** How long before now, or before the first event, a calendar opens. */
const LEAD_MINUTES = 60
/** Where a calendar opens when nothing says better: 7 in the morning. */
const MORNING_MINUTE = 420

/** All that places an event: any event with these can be laid out. */
export type PlacedEvent = Pick<ScheduleEvent, 'startAt' | 'endAt' | 'allDay'>

export interface DayPart<E extends PlacedEvent = ScheduleEvent> {
  readonly event: E
  readonly date: string
  /** Minutes since midnight on the wall, 0 to 1440; the end is never before the start. */
  readonly startMinute: number
  readonly endMinute: number
  /** It began on an earlier day. */
  readonly fromBefore: boolean
  /** It goes on into a later day. */
  readonly toAfter: boolean
}

/** The parts on one day, in reading order. */
export interface DayParts<E extends PlacedEvent = ScheduleEvent> {
  readonly date: string
  readonly allDay: readonly DayPart<E>[]
  readonly timed: readonly DayPart<E>[]
}

interface Span<E> {
  readonly event: E
  readonly firstDate: string
  readonly lastDate: string
  readonly startMinute: number
  readonly endMinute: number
}

function minuteOfDay(instant: number, timeZone: string): number {
  const { hour, minute } = zonedTime(instant, timeZone)
  return hour * MINUTES_PER_HOUR + minute
}

/** Reading the zone is slow on a phone, so each event is read once, whatever the days shown. */
function spanOf<E extends PlacedEvent>(event: E, timeZone: string): Span<E> {
  const startMs = Date.parse(event.startAt)
  const endMs = event.endAt === null ? startMs : Math.max(startMs, Date.parse(event.endAt))
  if (event.allDay) {
    const [firstDate, lastDate] = allDayDates(startMs, endMs, timeZone)
    return { event, firstDate, lastDate, startMinute: 0, endMinute: MINUTES_PER_DAY }
  }
  // An end at midnight belongs to the day that ends there.
  const lastDate = zonedTime(Math.max(startMs, endMs - 1), timeZone).date
  const end = zonedTime(endMs, timeZone)
  return {
    event,
    firstDate: zonedTime(startMs, timeZone).date,
    lastDate,
    startMinute: minuteOfDay(startMs, timeZone),
    endMinute: end.date > lastDate ? MINUTES_PER_DAY : minuteOfDay(endMs, timeZone),
  }
}

function partOn<E extends PlacedEvent>(span: Span<E>, date: string): DayPart<E> {
  const fromBefore = span.firstDate < date
  const toAfter = span.lastDate > date
  const startMinute = fromBefore ? 0 : span.startMinute
  return {
    event: span.event,
    date,
    startMinute,
    // When the clocks go back, an event can end at an earlier wall time than it began.
    endMinute: Math.max(startMinute, toAfter ? MINUTES_PER_DAY : span.endMinute),
    fromBefore,
    toAfter,
  }
}

function inReadingOrder(a: DayPart<PlacedEvent>, b: DayPart<PlacedEvent>): number {
  return (
    Number(b.fromBefore) - Number(a.fromBefore) ||
    a.startMinute - b.startMinute ||
    b.endMinute - a.endMinute
  )
}

export function partsByDay<E extends PlacedEvent>(
  events: readonly E[],
  dates: readonly string[],
  timeZone: string,
): DayParts<E>[] {
  const spans = events.map((event) => spanOf(event, timeZone))
  return dates.map((date) => {
    const parts = spans
      .filter((span) => span.firstDate <= date && date <= span.lastDate)
      .map((span) => partOn(span, date))
      .sort(inReadingOrder)
    return {
      date,
      allDay: parts.filter((part) => part.event.allDay),
      timed: parts.filter((part) => !part.event.allDay),
    }
  })
}

function lastsDays(event: PlacedEvent): boolean {
  return event.endAt !== null && Date.parse(event.endAt) - Date.parse(event.startAt) >= MS_PER_DAY
}

/** "5:30 to 6:30 PM", "until 1:00 AM", "from 5:00 PM" or "all day". */
export function partTime(part: DayPart<PlacedEvent>, timeZone: string, use24h: boolean): string {
  const { event, fromBefore, toAfter } = part
  if (event.allDay || (fromBefore && toAfter)) return ALL_DAY
  // What began before the day has an end, or it would not be on this one.
  if (fromBefore) return formatUntil(event.endAt!, timeZone, use24h)
  if (toAfter && lastsDays(event)) return `from ${formatTime(event.startAt, timeZone, use24h)}`
  return formatTimeRange(event.startAt, event.endAt, timeZone, use24h)
}

/** "Bike ride, Tuesday, January 5, 5:30 to 6:30 PM, Canal, fixed", for a screen reader. */
export function partLabel(part: DayPart, timeZone: string, use24h: boolean): string {
  const { title, location, fixed } = part.event
  const words = [title, formatDayLabel(part.date), partTime(part, timeZone, use24h)]
  if (location !== null) words.push(location)
  if (fixed) words.push('fixed')
  return words.join(', ')
}

/** The day and the time of a whole event, a line each. */
export function whenLines(
  event: PlacedEvent,
  today: string,
  timeZone: string,
  use24h: boolean,
): readonly string[] {
  const { firstDate, lastDate } = spanOf(event, timeZone)
  const day = (date: string): string =>
    yearOf(date) === yearOf(today)
      ? formatDayLabel(date)
      : `${formatDayLabel(date)}, ${yearOf(date)}`
  if (event.allDay) {
    const days = firstDate === lastDate ? day(firstDate) : `${day(firstDate)} to ${day(lastDate)}`
    return [days, 'All day']
  }
  if (event.endAt !== null && lastsDays(event)) {
    return [
      `From ${day(firstDate)}, ${formatTime(event.startAt, timeZone, use24h)}`,
      `to ${day(zonedTime(event.endAt, timeZone).date)}, ${formatTime(event.endAt, timeZone, use24h)}`,
    ]
  }
  return [day(firstDate), formatTimeRange(event.startAt, event.endAt, timeZone, use24h)]
}

/** The minute at the top of a calendar that opens: a little before now, or the first event. */
export function openingMinute(days: readonly DayParts[], nowMs: number, timeZone: string): number {
  const now = zonedTime(nowMs, timeZone)
  const starts = days.some((day) => day.date === now.date)
    ? [minuteOfDay(nowMs, timeZone)]
    : days.flatMap((day) =>
        day.timed.filter((part) => !part.fromBefore).map((part) => part.startMinute),
      )
  return starts.length === 0 ? MORNING_MINUTE : Math.max(0, Math.min(...starts) - LEAD_MINUTES)
}
