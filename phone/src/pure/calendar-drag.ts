// Where an event held and moved on the hour grid would land, and how the grid scrolls with it.
// A place is a day and a minute on the wall clock; speeds and heights are in points.

import { addDays } from './days'
import {
  MINUTES_PER_DAY,
  movedBy,
  slotOf,
  SNAP_MINUTES,
  type EventTime,
  type Slot,
} from './event-times'
import type { ScheduleEvent } from './types'
import { daysBetween } from './zone'

/** How near the top or the bottom of the grid a finger makes it scroll. */
export const EDGE_ZONE = 56
/** Points a second, where the zone begins and at the edge itself. */
export const MIN_SPEED = 120
export const MAX_SPEED = 720
const MS_PER_SECOND = 1000

export interface DragTarget {
  /** The place on the event where the finger took it. */
  readonly grabbed: Slot
  /** The place the finger is over now. The minute can be past either end of the day. */
  readonly pointed: Slot
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

/** The day under a finger that is `x` points into columns of `width` points together. */
export function columnAt(x: number, width: number, dates: readonly string[]): string {
  const index = Math.floor((x / width) * dates.length)
  return dates[clamp(index, 0, dates.length - 1)]!
}

/** The time of the event if it was let go here; null when that is the time it has. */
export function dropTime(
  event: Pick<ScheduleEvent, 'startAt' | 'endAt' | 'allDay'>,
  { grabbed, pointed }: DragTarget,
  timeZone: string,
): EventTime | null {
  const days = daysBetween(grabbed.day, pointed.day)
  const minutes = pointed.minute - grabbed.minute
  // An event that starts off the quarters must not jump to one because it was held.
  if (days === 0 && Math.abs(minutes) < SNAP_MINUTES / 2) return null
  const start = slotOf(event.startAt, timeZone)
  const minute = start.minute + minutes
  // Held by its morning, an event over midnight can move down until it starts on that day. The
  // quarter it lands on decides, or one from 11:45 PM on would stick there.
  const landing = Math.round(minute / SNAP_MINUTES) * SNAP_MINUTES
  const over = grabbed.day !== start.day && landing >= MINUTES_PER_DAY
  const slot = over
    ? { day: addDays(start.day, days + 1), minute: minute - MINUTES_PER_DAY }
    : { day: addDays(start.day, days), minute }
  const time = movedBy(event, slot, timeZone)
  return Date.parse(time.startAt) === Date.parse(event.startAt) ? null : time
}

/** Points a second for a finger at `y` on a grid `height` high: up is less than 0. */
export function edgeSpeed(y: number, height: number): number {
  const above = EDGE_ZONE - y
  const below = y - (height - EDGE_ZONE)
  const depth = Math.max(above, below)
  if (height <= 0 || depth <= 0) return 0
  const speed = MIN_SPEED + (MAX_SPEED - MIN_SPEED) * Math.min(depth / EDGE_ZONE, 1)
  return above > below ? -speed : speed
}

/** The scroll offset `ms` later, from 0 to `limit`. */
export function scrolled(offset: number, speed: number, ms: number, limit: number): number {
  return clamp(offset + (speed * ms) / MS_PER_SECOND, 0, Math.max(0, limit))
}
