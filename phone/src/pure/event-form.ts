// What the controls of an event's form do to its draft, and what is written on them.

import { formatTime } from './event-time'
import {
  allDayFrom,
  allDayOn,
  DEFAULT_LENGTH_MINUTES,
  endAfter,
  instantOf,
  lengthOf,
  SNAP_MINUTES,
  slotOf,
  snapped,
  timedAt,
  type Slot,
  type StoredTime,
} from './event-times'
import type { EventDraft } from './event-draft'
import { weekdayShort, yearOf } from './calendar'
import { addDays, allDayDates, formatDayTitle, localDateOf } from './days'
import { daysBetween } from './zone'

const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
const MINUTE_STEP = 5
const DAYS_PER_WEEK = 7
/** 9:00 AM, for an event that never had a time of day. */
const MORNING = 540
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

export interface Slots {
  readonly start: Slot | null
  readonly end: Slot | null
}

/** Where an event starts and ends; an all-day one on the days it was made for, in any zone. */
export function slotsOf({ startAt, endAt, allDay }: StoredTime, timeZone: string): Slots {
  if (allDay && startAt !== null && endAt !== null) {
    const [first, last] = allDayDates(Date.parse(startAt), Date.parse(endAt), timeZone)
    return { start: { day: first, minute: 0 }, end: { day: last, minute: MINUTES_PER_DAY - 1 } }
  }
  return {
    start: startAt === null ? null : slotOf(startAt, timeZone),
    end: endAt === null ? null : slotOf(endAt, timeZone),
  }
}

export function lengthOfDraft({ startAt, endAt }: EventDraft, timeZone: string): number {
  return startAt === null || endAt === null
    ? DEFAULT_LENGTH_MINUTES
    : lengthOf(startAt, endAt, timeZone)
}

const isEndBeforeStart = ({ startAt, endAt, allDay }: EventDraft): boolean =>
  !allDay && startAt !== null && endAt !== null && Date.parse(endAt) < Date.parse(startAt)

/**
 * Starts it there; its end moves along. An end at the start itself stays the mistake it is, and one
 * before it stays where it was picked: the start may be on its way there.
 */
export function startedAt(draft: EventDraft, slot: Slot, timeZone: string): EventDraft {
  if (isEndBeforeStart(draft)) return { ...draft, startAt: timedAt(slot, timeZone).startAt }
  if (!draft.allDay && draft.startAt !== null && draft.startAt === draft.endAt) {
    const { startAt } = timedAt(slot, timeZone)
    return { ...draft, startAt, endAt: startAt }
  }
  const time = draft.allDay
    ? allDayFrom(draft, slot.day, timeZone)
    : timedAt(slot, timeZone, lengthOfDraft(draft, timeZone))
  return { ...draft, ...time }
}

/**
 * Ends it there. An event shorter than a day whose time alone was changed ends at the next such
 * time after its start: 12:30 AM is of the next day, and 11:00 PM not any more. The time of the
 * start itself stays on that day: it is there on the way from 10:45 over 10:00 to 11:00.
 */
export function endedAt(draft: EventDraft, slot: Slot, timeZone: string): EventDraft {
  const { start, end } = slotsOf(draft, timeZone)
  if (start === null) return draft
  if (draft.allDay) return { ...draft, ...allDayOn(start.day, slot.day, timeZone) }
  const isSameDay = slot.day === (end ?? start).day
  if (isSameDay && lengthOfDraft(draft, timeZone) < MINUTES_PER_DAY) {
    const day = slot.minute >= start.minute ? start.day : addDays(start.day, 1)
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
  const { endAt } = draft
  const { start } = slotsOf(draft, timeZone)
  if (start === null) return draft
  const { day } = start
  if (!allDay) return { ...draft, ...timedAt({ day, minute }, timeZone) }
  // An end at midnight is of the day before.
  const last = endAt === null ? day : localDateOf(Date.parse(endAt) - 1, timeZone)
  return { ...draft, ...allDayOn(day, last < day ? day : last, timeZone) }
}

/** Lasts that long; its start stays, to the instant. */
export function lasting(draft: EventDraft, minutes: number, timeZone: string): EventDraft {
  if (draft.startAt === null) return draft
  return { ...draft, endAt: endAfter(draft.startAt, minutes, timeZone) }
}

/** An all-day event with the time of day it had `before`, on the day it starts on by now. */
export function timedAgain(
  draft: EventDraft,
  before: StoredTime | null,
  timeZone: string,
): EventDraft {
  const { start } = slotsOf(draft, timeZone)
  const was = before === null ? null : slotsOf(before, timeZone).start
  if (start === null || was === null) return withAllDay(draft, false, timeZone, MORNING)
  // Its time only: what was typed since then stays.
  const { startAt, endAt } = before!
  const timed = { ...draft, startAt, endAt, allDay: false }
  return start.day === was.day
    ? timed
    : startedAt(timed, { day: start.day, minute: was.minute }, timeZone)
}

export interface Clock {
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** "Tue" while that can only be one day, then "Tue, Jan 12". */
export function dayText(date: string, today: string): string {
  const ahead = daysBetween(today, date)
  if (ahead >= 0 && ahead < DAYS_PER_WEEK) return weekdayShort(date)
  const day = `${weekdayShort(date)}, ${formatDayTitle(date).split(', ')[1]}`
  return yearOf(date) === yearOf(today) ? day : `${day}, ${yearOf(date)}`
}

/** "Tue, 6:30 PM". */
export function dayTimeText(instant: string | null, { today, timeZone, use24h }: Clock): string {
  if (instant === null) return 'Not set'
  const day = dayText(slotOf(instant, timeZone).day, today)
  return `${day}, ${formatTime(instant, timeZone, use24h)}`
}
