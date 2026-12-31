// An event that was dragged to another time, and what became of it when no answer said so.

import { sameInstant } from './event-draft'
import type { EventTime, StoredTime } from './event-times'
import type { ScheduleEvent } from './types'

export interface Move {
  /** As it was before. */
  readonly event: ScheduleEvent
  /** Where it was dropped. */
  readonly time: EventTime
}

/** What the event's time, loaded after the move was sent, says of the move. */
export function judgeMove(
  { event, time }: Move,
  now: StoredTime,
): 'saved' | 'not_saved' | 'elsewhere' {
  const isAt = ({ startAt, endAt }: StoredTime): boolean =>
    sameInstant(startAt, now.startAt) && sameInstant(endAt, now.endAt)
  if (isAt(time)) return 'saved'
  return isAt(event) ? 'not_saved' : 'elsewhere'
}
