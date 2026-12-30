// What the controls of an event's form do to its draft, and what is written on them.

import { formatTime } from './event-time'
import {
  allDayOn,
  DEFAULT_LENGTH_MINUTES,
  instantOf,
  lengthOf,
  movedBy,
  SNAP_MINUTES,
  slotOf,
  snapped,
  timedAt,
  type Slot,
} from './event-times'
import type { EventDraft } from './event-draft'
import { weekdayShort, yearOf } from './calendar'
import { addDays, formatDayTitle, localDateOf } from './days'
import { daysBetween } from './zone'

const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
const MINUTE_STEP = 5
const DAYS_PER_WEEK = 7
const LENGTHS = [15, 30, 45, 60, 90, 120, 180, 240]
const MINUTES = Array.from({ length: MINUTES_PER_HOUR / MINUTE_STEP }, (_, i) => i * MINUTE_STEP)

const withOne = (list: readonly number[], one: number): readonly number[] =>
  [...new Set([...list, one])].sort((a, b) => a - b)

/** The lengths to choose from, with the one the event has. */
export const lengthsWith = (minutes: number): readonly number[] => withOne(LENGTHS, minutes)

/** The minutes of an hour to choose from, with the one the event has. */
export const minutesWith = (minute: number): readonly number[] => withOne(MINUTES, minute)

export const minuteLabel = (minute: number): string => String(minute).padStart(2, '0')

/** The quarter of an hour that a minute of the day is in. */
export function quarterAt(minute: number): number {
  return snapped(Math.floor(minute / SNAP_MINUTES) * SNAP_MINUTES)
}

export function lengthOfDraft({ startAt, endAt }: EventDraft, timeZone: string): number {
  return startAt === null || endAt === null
    ? DEFAULT_LENGTH_MINUTES
    : lengthOf(startAt, endAt, timeZone)
}

/** Starts it there; its end moves along. */
export function startedAt(draft: EventDraft, slot: Slot, timeZone: string): EventDraft {
  const time = draft.allDay
    ? movedBy(draft, slot, timeZone)
    : timedAt(slot, timeZone, lengthOfDraft(draft, timeZone))
  return { ...draft, ...time }
}

/**
 * Ends it there. An event shorter than a day whose time alone was changed ends at the next such
 * time after its start: 12:30 AM is of the next day, and 11:00 PM not any more.
 */
export function endedAt(draft: EventDraft, slot: Slot, timeZone: string): EventDraft {
  const { startAt, endAt, allDay } = draft
  if (startAt === null) return draft
  const start = slotOf(startAt, timeZone)
  if (allDay) return { ...draft, ...allDayOn(start.day, slot.day, timeZone) }
  const isSameDay = slot.day === (endAt === null ? start.day : slotOf(endAt, timeZone).day)
  if (isSameDay && lengthOfDraft(draft, timeZone) < MINUTES_PER_DAY) {
    const day = slot.minute > start.minute ? start.day : addDays(start.day, 1)
    return { ...draft, endAt: instantOf({ day, minute: slot.minute }, timeZone) }
  }
  return { ...draft, endAt: instantOf(slot, timeZone) }
}

/** On all the days it is on, or back at `minute` of the first one. */
export function withAllDay(
  draft: EventDraft,
  allDay: boolean,
  timeZone: string,
  minute: number,
): EventDraft {
  const { startAt, endAt } = draft
  if (startAt === null) return draft
  const { day } = slotOf(startAt, timeZone)
  if (!allDay) return { ...draft, ...timedAt({ day, minute }, timeZone) }
  // An end at midnight is of the day before.
  const last = endAt === null ? day : localDateOf(Date.parse(endAt) - 1, timeZone)
  return { ...draft, ...allDayOn(day, last < day ? day : last, timeZone) }
}

export interface Clock {
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** "Tue" while that can only be one day, then "Tue, Jan 12". */
function shortDay(date: string, today: string): string {
  const ahead = daysBetween(today, date)
  if (ahead >= 0 && ahead < DAYS_PER_WEEK) return weekdayShort(date)
  const day = `${weekdayShort(date)}, ${formatDayTitle(date).split(', ')[1]}`
  return yearOf(date) === yearOf(today) ? day : `${day}, ${yearOf(date)}`
}

/** "Tue, 6:30 PM"; the day alone when it has no time. */
export function dayTimeText(
  instant: string | null,
  { today, timeZone, use24h }: Clock,
  allDay = false,
): string {
  if (instant === null) return 'Not set'
  const day = shortDay(slotOf(instant, timeZone).day, today)
  return allDay ? day : `${day}, ${formatTime(instant, timeZone, use24h)}`
}
