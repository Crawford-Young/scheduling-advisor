// Calendar dates (YYYY-MM-DD) and wall-clock times in a named time zone. Only `Intl` reads the
// zone; the date maths runs in UTC, so the phone's own zone and daylight saving never enter it.

const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const HOURS_PER_DAY = 24
const NOON = 12
const ISO_DATE_LENGTH = 10
const SHORT_MONTH_LENGTH = 3

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

/** What a clock and calendar on the wall in one zone read. */
export interface ZonedTime {
  readonly date: string
  /** 0 to 23. */
  readonly hour: number
  readonly minute: number
}

// Building a formatter is slow, and a screen reads the same zone over and over.
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/**
 * 0 to 23 from what an engine writes. Asked for a 24-hour clock, some write midnight as 24, and
 * a phone's own engine may still answer on a 12-hour clock with AM or PM.
 */
export function hourOfDay(hour: number, dayPeriod: string | undefined): number {
  if (dayPeriod === undefined) return hour % HOURS_PER_DAY
  return (hour % NOON) + (dayPeriod.toUpperCase().startsWith('P') ? NOON : 0)
}

/** The wall clock at an instant (ISO text or epoch milliseconds) in `timeZone`. */
export function zonedTime(instant: string | number, timeZone: string): ZonedTime {
  const parts = formatterFor(timeZone).formatToParts(new Date(instant))
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)!.value
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    hour: hourOfDay(Number(part('hour')), parts.find((p) => p.type === 'dayPeriod')?.value),
    minute: Number(part('minute')),
  }
}

export function localDateOf(instant: string | number, timeZone: string): string {
  return zonedTime(instant, timeZone).date
}

export function todayIn(nowMs: number, timeZone: string): string {
  return localDateOf(nowMs, timeZone)
}

/** The date at UTC midnight, for maths that has no zone. */
function utc(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`)
}

export function addDays(date: string, days: number): string {
  return new Date(utc(date).getTime() + days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** The Sunday that opens the date's week. */
export function weekStartOf(date: string): string {
  return addDays(date, -utc(date).getUTCDay())
}

/** Sunday to Saturday of the date's week. */
export function weekDates(date: string): string[] {
  const start = weekStartOf(date)
  return Array.from({ length: DAYS_PER_WEEK }, (_, i) => addDays(start, i))
}

function weekdayName(date: string): string {
  return WEEKDAYS[utc(date).getUTCDay()]!
}

function monthName(date: string): string {
  return MONTHS[utc(date).getUTCMonth()]!
}

/** "S", "M", "T": the day strip's letter. */
export function weekdayLetter(date: string): string {
  return weekdayName(date).charAt(0)
}

/** "Tuesday, Jan 5". */
export function formatDayTitle(date: string): string {
  const month = monthName(date).slice(0, SHORT_MONTH_LENGTH)
  return `${weekdayName(date)}, ${month} ${utc(date).getUTCDate()}`
}

/** "Tuesday, January 5", for a screen reader. */
export function formatDayLabel(date: string): string {
  return `${weekdayName(date)}, ${monthName(date)} ${utc(date).getUTCDate()}`
}

/**
 * The first and last date of an all-day event. It is stored as midnight to 23:59 where it was made,
 * so its length says how many days it is, and the day that holds most of the first is where it starts.
 */
export function allDayDates(
  startMs: number,
  endMs: number,
  timeZone: string,
): readonly [string, string] {
  const days = Math.max(1, Math.round((endMs - startMs) / MS_PER_DAY))
  const first = localDateOf(startMs + MS_PER_DAY / 2, timeZone)
  return [first, addDays(first, days - 1)]
}
