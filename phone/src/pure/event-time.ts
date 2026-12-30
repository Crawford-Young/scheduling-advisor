// The times of events as a person reads them. Plain spaces and the word "to": no dashes.

import { zonedTime } from './days'

const NOON_HOUR = 12
const HOURS_PER_HALF_DAY = 12
const MINUTE_PAD_WIDTH = 2
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000

interface ClockText {
  readonly date: string
  readonly time: string
  /** "AM" or "PM"; empty on a 24 hour clock. */
  readonly period: string
}

function clockText(instant: string, timeZone: string, use24h: boolean): ClockText {
  const { date, hour, minute } = zonedTime(instant, timeZone)
  const minutes = String(minute).padStart(MINUTE_PAD_WIDTH, '0')
  if (use24h) return { date, time: `${hour}:${minutes}`, period: '' }
  const hour12 = hour % HOURS_PER_HALF_DAY || HOURS_PER_HALF_DAY
  return { date, time: `${hour12}:${minutes}`, period: hour < NOON_HOUR ? 'AM' : 'PM' }
}

function joined({ time, period }: ClockText): string {
  return period === '' ? time : `${time} ${period}`
}

/** "5:30 PM" or "17:30". */
export function formatTime(instant: string, timeZone: string, use24h: boolean): string {
  return joined(clockText(instant, timeZone, use24h))
}

/** "5:30 to 6:30 PM", "11:30 AM to 12:15 PM"; the start alone when there is no span. */
export function formatTimeRange(
  startAt: string,
  endAt: string | null,
  timeZone: string,
  use24h: boolean,
): string {
  const start = clockText(startAt, timeZone, use24h)
  if (endAt === null || endAt === startAt) return joined(start)
  const end = clockText(endAt, timeZone, use24h)
  const shared = start.date === end.date && start.period === end.period
  return `${shared ? start.time : joined(start)} to ${joined(end)}`
}

/** "45 min", "1 hr 15 min". */
export function lengthText(minutes: number): string {
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  const rest = minutes % MINUTES_PER_HOUR
  if (hours === 0) return `${rest} min`
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`
}

/** "7:15 PM, 30 min"; the start alone when there is no length. */
export function formatStartAndLength(
  startAt: string,
  endAt: string | null,
  timeZone: string,
  use24h: boolean,
): string {
  const start = formatTime(startAt, timeZone, use24h)
  const minutes =
    endAt === null ? 0 : Math.round((Date.parse(endAt) - Date.parse(startAt)) / MS_PER_MINUTE)
  return minutes > 0 ? `${start}, ${lengthText(minutes)}` : start
}

/** "until 1:00 AM", for an event that began the day before. */
export function formatUntil(endAt: string, timeZone: string, use24h: boolean): string {
  return `until ${formatTime(endAt, timeZone, use24h)}`
}
