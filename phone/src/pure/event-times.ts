// The time of an event from a day and a minute of the day on the wall, and back. An event keeps
// its length on the wall clock, also over a night that changes the clocks.

import { addDays, allDayDates, zonedTime } from './days'
import { daysBetween, instantAt } from './zone'

/** How long a new event is until the person says otherwise. */
export const DEFAULT_LENGTH_MINUTES = 45
/** An event made in the calendar or dragged there starts on these. */
export const SNAP_MINUTES = 15
const MINUTES_PER_HOUR = 60
export const MINUTES_PER_DAY = 1440
const LAST_MINUTE = MINUTES_PER_DAY - 1
const MINUTE_MS = 60_000

/** A place on the calendar: a date (YYYY-MM-DD) and the minutes since its midnight on the wall. */
export interface Slot {
  readonly day: string
  readonly minute: number
}

export interface EventTime {
  readonly startAt: string
  readonly endAt: string
  readonly allDay: boolean
}

/** The time of an event as it is stored: either end can be missing. */
export interface StoredTime {
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
}

export function slotOf(instant: string | number, timeZone: string): Slot {
  const { date, hour, minute } = zonedTime(instant, timeZone)
  return { day: date, minute: hour * MINUTES_PER_HOUR + minute }
}

/** The instant of a slot. The minute may go past midnight into the next days. */
export function instantOf({ day, minute }: Slot, timeZone: string): string {
  return instantAt(day, 0, minute, timeZone).toISOString()
}

/** The nearest quarter of an hour that starts on the same day. */
export function snapped(minute: number): number {
  const nearest = Math.round(minute / SNAP_MINUTES) * SNAP_MINUTES
  return Math.max(0, Math.min(nearest, MINUTES_PER_DAY - SNAP_MINUTES))
}

/** Whether a clock that shows this instant's time shows it again `laterMs` after. */
function isShownAgain(startMs: number, laterMs: number, timeZone: string): boolean {
  const first = slotOf(startMs, timeZone)
  const again = slotOf(startMs + laterMs, timeZone)
  return first.day === again.day && first.minute === again.minute
}

/**
 * The end of an event that starts then and is `minutes` long on the wall clock. One that starts in
 * the hour the clocks show twice is that long in real time, or a pass would be added or left out.
 */
export function endAfter(startAt: string, minutes: number, timeZone: string): string {
  const { day, minute } = slotOf(startAt, timeZone)
  const onTheWall = instantOf({ day, minute: minute + minutes }, timeZone)
  const startMs = Date.parse(startAt)
  const extraMs = Date.parse(onTheWall) - startMs - minutes * MINUTE_MS
  return extraMs !== 0 && isShownAgain(startMs, extraMs, timeZone)
    ? new Date(startMs + minutes * MINUTE_MS).toISOString()
    : onTheWall
}

/** An event with a time of day, `minutes` long on the wall clock. */
export function timedAt(
  slot: Slot,
  timeZone: string,
  minutes: number = DEFAULT_LENGTH_MINUTES,
): EventTime {
  const startAt = instantOf(slot, timeZone)
  // Counted from what the clock shows then: a start that the clocks skip is a later one.
  return { startAt, endAt: endAfter(startAt, minutes, timeZone), allDay: false }
}

/** An all-day event: midnight of its first day to 23:59 of its last. */
export function allDayOn(first: string, last: string, timeZone: string): EventTime {
  return {
    startAt: instantOf({ day: first, minute: 0 }, timeZone),
    endAt: instantOf({ day: last, minute: LAST_MINUTE }, timeZone),
    allDay: true,
  }
}

/** How many minutes an event takes on the wall clock, as `timedAt` counts them: 1 at least. */
export function lengthOf(startAt: string, endAt: string, timeZone: string): number {
  const start = slotOf(startAt, timeZone)
  const end = slotOf(endAt, timeZone)
  const onTheWall = daysBetween(start.day, end.day) * MINUTES_PER_DAY + end.minute - start.minute
  const startMs = Date.parse(startAt)
  const realMs = Date.parse(endAt) - startMs
  const extraMs = realMs - onTheWall * MINUTE_MS
  const isReal = onTheWall <= 0 || (extraMs > 0 && isShownAgain(startMs, extraMs, timeZone))
  return isReal ? Math.max(1, Math.round(realMs / MINUTE_MS)) : onTheWall
}

/** An all-day event with another first day, on as many days. One that had no days has that one. */
export function allDayFrom({ startAt, endAt }: StoredTime, day: string, zone: string): EventTime {
  if (startAt === null || endAt === null) return allDayOn(day, day, zone)
  const [first, last] = allDayDates(Date.parse(startAt), Date.parse(endAt), zone)
  if (day === first) return { startAt, endAt, allDay: true }
  return allDayOn(day, addDays(day, daysBetween(first, last)), zone)
}

/**
 * The event dropped on a slot: a new start on a quarter hour, and the length it had. Dropped where
 * it is, it stays as it is, also on the second pass of a repeated hour.
 */
export function movedBy(time: StoredTime, to: Slot, timeZone: string): EventTime {
  const { startAt, endAt, allDay } = time
  if (allDay) return allDayFrom(time, to.day, timeZone)
  const slot = { day: to.day, minute: snapped(to.minute) }
  if (startAt === null || endAt === null) return timedAt(slot, timeZone)
  const own = slotOf(startAt, timeZone)
  const isOwn = own.day === to.day && (own.minute === to.minute || own.minute === slot.minute)
  if (isOwn) return { startAt, endAt, allDay }
  return timedAt(slot, timeZone, lengthOf(startAt, endAt, timeZone))
}

/** The next quarter of an hour from now, for an event made with a button. */
export function nextFreeStart(nowMs: number, timeZone: string): Slot {
  const quarter = SNAP_MINUTES * MINUTE_MS
  let atMs = Math.ceil(nowMs / quarter) * quarter
  // A slot in the repeated hour means its first pass, which may be over.
  while (Date.parse(instantOf(slotOf(atMs, timeZone), timeZone)) < nowMs) atMs += quarter
  return slotOf(atMs, timeZone)
}
