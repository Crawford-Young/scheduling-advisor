/**
 * The phone calendar shows three days of the library's Sunday–Saturday week
 * at a time (`ThreeDayWeekView`). A window is the index of its first day in
 * that week, 0 (Sun–Tue) to `LAST_WINDOW_START` (Thu–Sat); it never crosses a
 * Saturday→Sunday boundary because the library shows one week at a time.
 * Local `Date` getters throughout, per the local-wall-clock invariant.
 */
import { weekParamFromDate } from '@/lib/calendar-week-param'

/** Days a phone window shows. */
export const WINDOW_DAYS = 3
const DAYS_PER_WEEK = 7
export const LAST_WINDOW_START = DAYS_PER_WEEK - WINDOW_DAYS
const MS_PER_DAY = 86_400_000
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

export type WindowDirection = 1 | -1

export interface DayWindow {
  /** `YYYY-MM-DD` of the week's Sunday. */
  readonly sunday: string
  readonly start: number
}

export interface WindowStep {
  readonly start: number
  /** -1/1 when the step crosses into the previous/next week, else 0. */
  readonly weekDelta: -1 | 0 | 1
}

/** Local midnight of a `YYYY-MM-DD` date. */
function localDate(iso: string): Date {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year!, month! - 1, day!)
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

function clampStart(weekday: number): number {
  return Math.min(weekday, LAST_WINDOW_START)
}

/**
 * The first window for a week. A `?week=` that is not a Sunday was linked to a
 * day (global search, a session breadcrumb), so the window starts there. Else
 * the window starts on today when today is in the shown week, and on Sunday
 * when it is not. Late weekdays clamp so all three days stay in the week.
 */
export function initialWindowStart(weekParam: string | undefined, today: Date): number {
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  if (weekParam === undefined) return clampStart(todayStart.getDay())
  const linked = localDate(weekParam)
  if (linked.getDay() !== 0) return clampStart(linked.getDay())
  const daysIn = Math.round((todayStart.getTime() - linked.getTime()) / MS_PER_DAY)
  return daysIn >= 0 && daysIn < DAYS_PER_WEEK ? clampStart(daysIn) : 0
}

/** `YYYY-MM-DD` of the Sunday starting the week the library shows for this `?week=`. */
export function shownWeekSunday(weekParam: string | undefined, today: Date): string {
  const anchor = weekParam === undefined ? today : localDate(weekParam)
  return weekParamFromDate(addDays(anchor, -anchor.getDay()))
}

/** The window a picked date lands on: its week, starting on it (late weekdays clamp). */
export function windowForDate(date: Date): DayWindow {
  return {
    sunday: weekParamFromDate(addDays(date, -date.getDay())),
    start: clampStart(date.getDay()),
  }
}

/** Local midnight of a window's first day. */
export function windowFirstDay(sundayIso: string, start: number): Date {
  return addDays(localDate(sundayIso), start)
}

/**
 * Steps a window three days. Inside the week it stops at the first or last
 * full window; from that edge the next step moves to the neighbouring week.
 */
export function stepWindow(start: number, direction: WindowDirection): WindowStep {
  if (direction === 1) {
    return start === LAST_WINDOW_START
      ? { start: 0, weekDelta: 1 }
      : { start: Math.min(start + WINDOW_DAYS, LAST_WINDOW_START), weekDelta: 0 }
  }
  return start === 0
    ? { start: LAST_WINDOW_START, weekDelta: -1 }
    : { start: Math.max(start - WINDOW_DAYS, 0), weekDelta: 0 }
}

/** "Dec 6 – 8", or "Dec 30 – Jan 1" when the window crosses a month. */
export function windowLabel(sundayIso: string, start: number): string {
  const first = windowFirstDay(sundayIso, start)
  const last = addDays(first, WINDOW_DAYS - 1)
  const from = `${MONTHS[first.getMonth()]} ${first.getDate()}`
  const to =
    last.getMonth() === first.getMonth()
      ? String(last.getDate())
      : `${MONTHS[last.getMonth()]} ${last.getDate()}`
  return `${from} – ${to}`
}
