// An edit form's time saved over the one stored now. The calendar and the
// Events page share it. Client-safe; the day math reads LOCAL Date getters.
import { rebaseTime, type TypedTime } from '@/components/forms/event-form-submit'
import {
  currentTimeOf,
  type EventTime,
  type MovesRetimed,
  type RetimedEvent,
  type TimeRefusalReason,
} from '@/lib/time-changed'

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
    // An edit with no time of its own opens again over the stored one.
    const shownTime = time.startAt === undefined ? current : time
    return { refusedTime: current, shownTime, reason: 'other-weekday' }
  }
  return send(time, current)
}

/**
 * Sends a time edit that shifts a whole series from the event's stored time: a
 * time changed elsewhere since the form opened would make it another shift, so
 * nothing is sent again. The form shows the parts the person changed over the
 * time stored now, for them to check and save.
 */
export async function saveOnSeenTime<T extends object>({
  values,
  opening,
  send,
}: Omit<CurrentTimeSave<T>, 'fits'>): Promise<T | TimeRefusal> {
  const result = await send(values, opening)
  const current = currentTimeOf(result)
  if (current === null) return result
  const shownTime = rebaseTime(values, opening, current)
  return shownTime === null
    ? { refusedTime: current, shownTime: current, reason: 'ends-before-start' }
    : { refusedTime: current, shownTime, reason: 'series-shift' }
}

/** One event as a drag, or Move to…, dropped it. */
export interface DraggedMove {
  readonly id: string
  readonly startAt: string
  readonly endAt: string
  /** The time it showed before the move; absent, none is known and none is checked. */
  readonly opening?: EventTime
}

export interface SentMove {
  readonly id: string
  readonly startAt: string
  readonly endAt: string
  readonly timeSeen?: EventTime
}

export interface CurrentMovesSave<T extends object> {
  readonly moves: readonly DraggedMove[]
  /** One server call that moves all of them or none. */
  readonly send: (moves: readonly SentMove[]) => Promise<T>
}

/** The events a bulk move's refusal names; none for any other answer. */
function retimedOf(result: object): readonly RetimedEvent[] {
  return currentTimeOf(result) === null ? [] : (result as MovesRetimed).retimed
}

function sentMove({ id, startAt, endAt, opening }: DraggedMove): SentMove {
  return { id, startAt, endAt, ...(opening === undefined ? {} : { timeSeen: opening }) }
}

function lengthOf(startAt: string, endAt: string): number {
  return Date.parse(endAt) - Date.parse(startAt)
}

// The move over the time stored now: the parts the drag changed, else why not.
function rebasedMove(move: DraggedMove, current: EventTime): SentMove | TimeRefusal {
  const { id, startAt, endAt, opening } = move
  const refused = (reason: TimeRefusalReason): TimeRefusal => ({
    refusedTime: current,
    shownTime: current,
    reason,
  })
  // Only a move sent with `timeSeen` is ever named as changed.
  if (current.allDay !== opening!.allDay) return refused('all-day-changed')
  const time = rebaseTime({ startAt, endAt, allDay: current.allDay }, opening!, current)
  if (time === null) return refused('ends-before-start')
  // A move changes where an event is, not how long it is, so the length stored
  // now stands. All-day lengths are days, which `rebaseTime` already keeps.
  const moved =
    !current.allDay && lengthOf(startAt, endAt) === lengthOf(opening!.startAt!, opening!.endAt!)
  const end = moved
    ? new Date(Date.parse(time.startAt!) + lengthOf(current.startAt!, current.endAt!)).toISOString()
    : time.endAt!
  return { id, startAt: time.startAt!, endAt: end, timeSeen: current }
}

/**
 * Sends a drag's moves, each with the time its chip showed. When any time was
 * changed elsewhere since, the server moves nothing and names those events: the
 * parts the drag changed go over each (`rebaseTime`), so a resize keeps the
 * other edge as stored and a move keeps the stored length, and all are sent once
 * more. One that no longer goes
 * with the drag, or whose All day changed, refuses the whole move, and so does
 * a time changed once more while they were resent: there is no third try.
 */
export async function saveMovesOnCurrentTime<T extends object>({
  moves,
  send,
}: CurrentMovesSave<T>): Promise<T | TimeRefusal> {
  const result = await send(moves.map(sentMove))
  const retimed = retimedOf(result)
  if (retimed.length === 0) return result
  const again: SentMove[] = []
  for (const move of moves) {
    const changed = retimed.find(({ id }) => id === move.id)
    const next = changed ? rebasedMove(move, changed.current) : sentMove(move)
    if ('reason' in next) return next
    again.push(next)
  }
  const second = await send(again)
  const [twice] = retimedOf(second)
  if (twice === undefined) return second
  return { refusedTime: twice.current, shownTime: twice.current, reason: 'changed-again' }
}

/** The refusal in a save's answer; null for any other answer. */
export function timeRefusalOf(result: object): TimeRefusal | null {
  return 'refusedTime' in result ? (result as TimeRefusal) : null
}
