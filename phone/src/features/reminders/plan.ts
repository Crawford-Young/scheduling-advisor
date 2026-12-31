/** Which events get a reminder on this phone, and what that changes about those already set. */
import type { LoadedSchedule } from '@/data/queries'
import { localDateOf, weekStartOf } from '@/pure/days'
import { formatTime } from '@/pure/event-time'
import type { ScheduleEvent } from '@/pure/types'

import type { PlannedReminder, SetReminder } from './phone-notifications'

/** An iPhone keeps 64 at most, and drops the rest without a word. */
export const MOST_AT_ONCE = 60

const MS_PER_MINUTE = 60_000

/** One that comes this soon is left alone when it is right: setting it again could lose it. */
const TOO_SOON_TO_TOUCH_MS = 5_000

export type LoadedWeek = Pick<LoadedSchedule, 'events' | 'timeZone' | 'to' | 'truncated'>

/** What the phone knows of the calendar. */
export interface Loaded {
  readonly weeks: readonly LoadedWeek[]
  /** The events of those weeks, each once, with the waiting check-ins in them. */
  readonly events: readonly ScheduleEvent[]
  readonly timeZone: string
  readonly use24h: boolean
}

export interface ReminderInput extends Loaded {
  readonly nowMs: number
  /** Also sets those again that are as they should be. */
  readonly again?: boolean
}

export interface ReminderChanges {
  readonly set: readonly PlannedReminder[]
  /** Ids of events. */
  readonly remove: readonly string[]
}

const mayRemind = ({ allDay, status, checkIn }: ScheduleEvent): boolean =>
  !allDay && status === 'pending' && checkIn === null

/** The title and the time only: it shows on a locked phone. */
function reminderFor(
  { id, title, startAt }: ScheduleEvent,
  lead: number,
  { timeZone, use24h }: Loaded,
): PlannedReminder {
  return {
    eventId: id,
    startAt,
    fireAtMs: Date.parse(startAt) - lead * MS_PER_MINUTE,
    title,
    body: lead === 0 ? 'Starting now' : `Starts at ${formatTime(startAt, timeZone, use24h)}`,
  }
}

/** Whether the week would list an event that starts then. */
function covers({ events, timeZone, to, truncated }: LoadedWeek, startAt: string): boolean {
  const date = localDateOf(startAt, timeZone)
  if (date < weekStartOf(to) || date > to) return false
  const startMs = Date.parse(startAt)
  // Of several that start with the last one, some may be cut off.
  return !truncated || events.some((event) => Date.parse(event.startAt) > startMs)
}

function isSame(a: PlannedReminder, b: PlannedReminder): boolean {
  return (
    a.fireAtMs === b.fireAtMs && a.startAt === b.startAt && a.title === b.title && a.body === b.body
  )
}

const bySoonest = (a: PlannedReminder, b: PlannedReminder): number =>
  a.fireAtMs - b.fireAtMs || (a.eventId < b.eventId ? -1 : 1)

/** What to change so that `current`, which the phone has set, is as the calendar wants it. */
export function changesFor(input: ReminderInput, current: readonly SetReminder[]): ReminderChanges {
  const { weeks, events, nowMs, again = false } = input
  const held = new Map(current.map((reminder) => [reminder.eventId, reminder]))
  const byId = new Map(events.map((event) => [event.id, event]))

  /** What should be there for one that is set. Null when nothing should. */
  function wantedFor(reminder: SetReminder): PlannedReminder | null {
    const event = byId.get(reminder.eventId)
    if (event === undefined) {
      return weeks.some((week) => covers(week, reminder.startAt)) ? null : reminder
    }
    if (!mayRemind(event)) return null
    const { remindMinutesBefore: lead } = event
    // The server does not say, which is not the same as none.
    if (lead === undefined) return reminder
    return lead === null ? null : reminderFor(event, lead, input)
  }

  const added = events.flatMap((event) => {
    const lead = event.remindMinutesBefore
    const isNew = !held.has(event.id) && mayRemind(event)
    return isNew && typeof lead === 'number' ? [reminderFor(event, lead, input)] : []
  })
  const kept = current.map(wantedFor).filter((reminder) => reminder !== null)
  const wanted = [...added, ...kept]
    .filter(({ fireAtMs }) => fireAtMs > nowMs)
    .sort(bySoonest)
    .slice(0, MOST_AT_ONCE)
  // Its moment has just come: the phone shows it any second now.
  const due = kept.filter((reminder) => {
    const set = held.get(reminder.eventId)!
    return reminder.fireAtMs <= nowMs && isSame(reminder, set)
  })

  const staying = new Set([...wanted, ...due].map(({ eventId }) => eventId))
  return {
    set: wanted.filter((reminder) => {
      const set = held.get(reminder.eventId)
      if (set === undefined || !isSame(reminder, set)) return true
      return again && reminder.fireAtMs - nowMs > TOO_SOON_TO_TOUCH_MS
    }),
    remove: current.map(({ eventId }) => eventId).filter((id) => !staying.has(id)),
  }
}
