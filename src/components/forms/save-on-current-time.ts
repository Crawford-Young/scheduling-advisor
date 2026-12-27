// An edit form's time saved over the one stored now. The calendar and the
// Events page share it. Client-safe; the day math reads LOCAL Date getters.
import { rebaseTime, type TypedTime } from '@/components/forms/event-form-submit'
import { currentTimeOf, type EventTime, type TimeRefusalReason } from '@/lib/time-changed'

/** A save that wrote nothing: the person's edit does not go with the time as stored now. */
export interface TimeRefusal {
  readonly refusedTime: EventTime
  /** What the form shows next, over that stored time. */
  readonly shownTime: TypedTime
  readonly reason: TimeRefusalReason
}

export interface CurrentTimeSave<T extends object> {
  readonly values: TypedTime
  /** The stored time the form opened over. */
  readonly opening: EventTime
  /** One server call with that time, and the stored time it was worked out from. */
  readonly send: (time: TypedTime, timeSeen: EventTime) => Promise<T>
  /** Whether the save still means the same over the stored time; absent, it always does. */
  readonly fits?: (current: EventTime, time: TypedTime) => boolean
}

/**
 * Sends a time edit. When the time was changed elsewhere since the form opened
 * the server writes nothing and names it: the parts the person changed go over
 * it (`rebaseTime`) and are sent once more. A second change in between comes
 * back as any other failed save, never a third try.
 */
export async function saveOnCurrentTime<T extends object>({
  values,
  opening,
  send,
  fits,
}: CurrentTimeSave<T>): Promise<T | TimeRefusal> {
  const result = await send(values, opening)
  const current = currentTimeOf(result)
  if (current === null) return result
  const time = rebaseTime(values, opening, current)
  if (time === null) {
    return { refusedTime: current, shownTime: current, reason: 'ends-before-start' }
  }
  if (fits !== undefined && !fits(current, time)) {
    return { refusedTime: current, shownTime: time, reason: 'other-weekday' }
  }
  return send(time, current)
}

/** The refusal in a save's answer; null for any other answer. */
export function timeRefusalOf(result: object): TimeRefusal | null {
  return 'refusedTime' in result ? (result as TimeRefusal) : null
}
