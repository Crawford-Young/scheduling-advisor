// Which days a calendar view shows, how it moves, and the names of days, months and hours.

import { addDays, formatDayLabel, weekDates, weekStartOf } from './days'

export type CalendarViewName = 'day' | 'three-days' | 'week' | 'agenda'

const DAYS_PER_WEEK = 7
const HOURS_PER_HALF_DAY = 12
const SHORT_NAME_LENGTH = 3
const YEAR_LENGTH = 4
const MONTH_LENGTH = 7
/** From the first of any month, this many days on is in the next one. */
const PAST_MONTH_END = 31

const DAYS_SHOWN: Readonly<Record<CalendarViewName, number>> = {
  day: 1,
  'three-days': 3,
  week: DAYS_PER_WEEK,
  agenda: DAYS_PER_WEEK,
}

const STEP_NAMES: Readonly<Record<CalendarViewName, string>> = {
  day: 'day',
  'three-days': '3 days',
  week: 'week',
  agenda: '7 days',
}

/** Whether a text kept or typed somewhere names a view. */
export function isViewName(value: string | null): value is CalendarViewName {
  return value !== null && Object.hasOwn(DAYS_SHOWN, value)
}

function daysFrom(date: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(date, i))
}

/** Week shows the Sunday to Saturday around the date; the others start at the date. */
export function datesFor(view: CalendarViewName, date: string): string[] {
  return view === 'week' ? weekDates(date) : daysFrom(date, DAYS_SHOWN[view])
}

/** The date one view further (1) or back (-1). */
export function stepDate(view: CalendarViewName, date: string, direction: 1 | -1): string {
  return addDays(date, direction * DAYS_SHOWN[view])
}

/** What a step moves by, as in "Next week" and "Next 3 days". */
export function stepName(view: CalendarViewName): string {
  return STEP_NAMES[view]
}

export function yearOf(date: string): string {
  return date.slice(0, YEAR_LENGTH)
}

function monthName(date: string): string {
  // "Tuesday, January 5".
  return formatDayLabel(date).split(' ')[1]!
}

/** "January", or "Jan 2028" in another year than today's. */
export function monthTitle(date: string, today: string): string {
  const name = monthName(date)
  return yearOf(date) === yearOf(today)
    ? name
    : `${name.slice(0, SHORT_NAME_LENGTH)} ${yearOf(date)}`
}

/** "January 2027". */
export function monthLabel(date: string): string {
  return `${monthName(date)} ${yearOf(date)}`
}

/** "Tue". */
export function weekdayShort(date: string): string {
  return formatDayLabel(date).slice(0, SHORT_NAME_LENGTH)
}

/** "Sunday, January 3 to Saturday, January 9"; the day alone when there is one. */
export function rangeLabel(dates: readonly string[]): string {
  const first = formatDayLabel(dates[0]!)
  return dates.length === 1 ? first : `${first} to ${formatDayLabel(dates[dates.length - 1]!)}`
}

/** "5 PM" or "17:00". */
export function hourLabel(hour: number, use24h: boolean): string {
  if (use24h) return `${hour}:00`
  return `${hour % HOURS_PER_HALF_DAY || HOURS_PER_HALF_DAY} ${hour < HOURS_PER_HALF_DAY ? 'AM' : 'PM'}`
}

function monthOf(date: string): string {
  return date.slice(0, MONTH_LENGTH)
}

function firstOfMonth(date: string): string {
  return `${monthOf(date)}-01`
}

/** The first day of the month before (-1) or after (1). */
export function addMonths(date: string, direction: 1 | -1): string {
  const first = firstOfMonth(date)
  return firstOfMonth(addDays(first, direction === 1 ? PAST_MONTH_END : -1))
}

/** The rows of the date's month, Sunday to Saturday; null where another month's day would be. */
export function monthWeeks(date: string): (string | null)[][] {
  const next = addMonths(date, 1)
  const weeks: (string | null)[][] = []
  for (
    let sunday = weekStartOf(firstOfMonth(date));
    sunday < next;
    sunday = addDays(sunday, DAYS_PER_WEEK)
  ) {
    weeks.push(weekDates(sunday).map((day) => (monthOf(day) === monthOf(date) ? day : null)))
  }
  return weeks
}
