// An edit of a time that was changed elsewhere since its form opened: the
// server's refusal, which names the time as stored now, and the words the
// person reads. Pure and client-safe. The words read LOCAL Date getters.
import { z } from 'zod'
import { changesTime, instantMs, type StoredTimes } from '@/lib/event-time-change'
import { instantSchema } from '@/lib/schemas/instant'
import { clockTime } from '@/lib/time-of-day'

const MINUTES_PER_HOUR = 60

/** The refusal of a time edit whose `timeSeen` is not the time stored now. */
export const TIME_CHANGED_ELSEWHERE = 'The time was changed elsewhere. Nothing was saved.'

/**
 * A drag or Move to… that wrote nothing for that, however many events it held.
 * It does not say who changed it: it can be this tab's own earlier write.
 */
export const NOTHING_MOVED = 'Nothing was moved: a time had changed.'

/** An event's time, both instants null when it has none. */
export interface EventTime {
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
}

/** Nothing was written: the time as stored now, for the form to measure its edit against. */
export interface TimeChangedElsewhere {
  readonly error: typeof TIME_CHANGED_ELSEWHERE
  readonly current: EventTime
}

/** One event of a move whose time changed elsewhere, as it is stored now. */
export interface RetimedEvent {
  readonly id: string
  readonly current: EventTime
}

/** The bulk move's refusal: nothing moved, and every event that changed is named. */
export interface MovesRetimed extends TimeChangedElsewhere {
  readonly retimed: readonly RetimedEvent[]
}

/**
 * The time an edit form or drag started from, sent beside a changed time and with
 * every "Every <Weekday>" save. Only a precondition: it is compared, never
 * written. Absent, the save is as before.
 */
export const timeSeenSchema = z
  .strictObject({
    startAt: instantSchema.nullable(),
    endAt: instantSchema.nullable(),
    allDay: z.boolean(),
  })
  .optional()

/** The refusal when the row's time is not the one the form saw; null when it is, or none was sent. */
export function timeChangedSince(
  seen: EventTime | undefined,
  stored: StoredTimes,
): TimeChangedElsewhere | null {
  if (seen === undefined || !changesTime(seen, stored)) return null
  return {
    error: TIME_CHANGED_ELSEWHERE,
    current: {
      startAt: stored.startAt?.toISOString() ?? null,
      endAt: stored.endAt?.toISOString() ?? null,
      allDay: stored.allDay,
    },
  }
}

/** The time as stored now, from a save refused for it; null for any other answer. */
export function currentTimeOf(result: object): EventTime | null {
  const { error, current } = result as Partial<TimeChangedElsewhere>
  return error === TIME_CHANGED_ELSEWHERE && current !== undefined ? current : null
}

function dayWords(date: Date): string {
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}

function clockWords(date: Date, use24h: boolean): string {
  return clockTime(date.getHours() * MINUTES_PER_HOUR + date.getMinutes(), use24h)
}

/** The stored time in words: "Thu, Jan 8, 10:00 AM - 11:00 AM". */
export function timeWords(time: EventTime, use24h: boolean): string {
  if (time.startAt === null || time.endAt === null) return 'no time'
  const start = new Date(time.startAt)
  const day = dayWords(start)
  if (time.allDay) return `${day}, all day`
  const end = new Date(time.endAt)
  const endDay = dayWords(end) === day ? '' : `${dayWords(end)}, `
  return `${day}, ${clockWords(start, use24h)} - ${endDay}${clockWords(end, use24h)}`
}

/** Why a time edit was not saved over the time stored now. */
export type TimeRefusalReason =
  'ends-before-start' | 'other-weekday' | 'series-shift' | 'all-day-changed' | 'changed-again'

/** What the person reads then: the time as stored now, and what is wrong with their change. */
export function timeRefusalText(
  current: EventTime,
  reason: TimeRefusalReason,
  use24h: boolean,
): string {
  const now = timeWords(current, use24h)
  switch (reason) {
    case 'ends-before-start':
      return `The time is now ${now}. Your change would end before it starts.`
    case 'other-weekday':
      return `The event is now ${now}. Nothing was saved. Check the day and save again.`
    case 'series-shift':
      return `The time is now ${now}, so the series was not changed. Check the time and save again.`
    case 'all-day-changed':
    case 'changed-again':
      return `The event is now ${now}. Nothing was moved.`
  }
}

/** Where a drag let a chip go. */
export interface DroppedTime {
  readonly startAt: string
  readonly endAt: string
}

/**
 * What the person reads after a drag that saved somewhere other than the drop,
 * because a part they did not drag followed the time stored now; null when it
 * landed as dropped. `written` answers `dropped` one for one.
 */
export function landedElsewhereText(
  dropped: readonly DroppedTime[],
  written: readonly EventTime[],
  use24h: boolean,
): string | null {
  const asDropped = dropped.every(({ startAt, endAt }, index) => {
    const saved = written[index]!
    return (
      instantMs(startAt) === instantMs(saved.startAt) && instantMs(endAt) === instantMs(saved.endAt)
    )
  })
  if (asDropped) return null
  if (dropped.length > 1) {
    return 'Saved, but not every event is where you dropped it: a time had changed.'
  }
  return `Saved as ${timeWords(written[0]!, use24h)}: the time had changed.`
}
