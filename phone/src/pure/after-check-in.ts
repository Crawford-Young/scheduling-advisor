// What the screen after a check-in says: the habit's count, when it comes again, and what is
// next today. The events and the habits are taken with the check-in already in them.

import { addDays, formatDayTitle, localDateOf, todayIn } from './days'
import { formatTime } from './event-time'
import { buildDay, type DayInput, type StepIcon } from './today'
import type { WeekProgress } from './week-progress'
import type { EventDetail, ScheduleEvent } from './types'

/** From the seventh day on, a weekday's name could mean today's. */
const DAYS_BY_NAME = 6
const SHORT_NAME_LENGTH = 3

export interface NextUp {
  readonly title: string
  readonly timeText: string
  readonly icon: StepIcon
}

export interface NextOfHabit {
  /** "One more fits on Thursday at 5:30 PM." when that fills the week, else "The next one is …". */
  readonly text: string
  /** "Thu", when it falls in the week that is counted. */
  readonly day: string | null
}

export interface AfterCheckIn {
  readonly progress: WeekProgress | null
  readonly again: NextOfHabit | null
  readonly next: NextUp | null
}

export interface AfterCheckInInput extends Omit<DayInput, 'date'> {
  /** The one that was checked in. */
  readonly event: Pick<EventDetail, 'id' | 'seriesId' | 'startAt'>
}

function progressOf({ event, ...input }: AfterCheckInInput): WeekProgress | null {
  if (event.startAt === null) return null
  const { path } = buildDay({ ...input, date: localDateOf(event.startAt, input.timeZone) })
  return path.find((step) => step.event.id === event.id)?.progress ?? null
}

const isOpen = ({ status, checkIn }: ScheduleEvent): boolean =>
  status !== 'completed' && checkIn === null

function dayText(date: string, today: string): string {
  if (date === today) return 'later today'
  if (date === addDays(today, 1)) return 'tomorrow'
  const title = formatDayTitle(date)
  return `on ${date <= addDays(today, DAYS_BY_NAME) ? title.split(',')[0] : title}`
}

function againOf(input: AfterCheckInInput): NextOfHabit | null {
  const { event, events, habits, nowMs, timeZone, use24h } = input
  const habit = habits?.habits.find(({ id }) => id === event.seriesId)
  if (habits === null || habit === undefined) return null
  const dateOf = (instant: string): string => localDateOf(instant, timeZone)

  const inWeek = events
    .filter(
      (other) =>
        other.seriesId === habit.id &&
        other.id !== event.id &&
        isOpen(other) &&
        Date.parse(other.startAt) > nowMs,
    )
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))[0]
  // The week's events are all here, so for this week the habit has nothing to add to them.
  // The API's next start can be the one that was just checked in ahead of time.
  const later =
    habit.nextStartAt !== null &&
    dateOf(habit.nextStartAt) > habits.weekEnd &&
    Date.parse(habit.nextStartAt) !== Date.parse(event.startAt ?? '')
      ? habit.nextStartAt
      : null
  const startAt = inWeek?.startAt ?? later
  if (startAt === null) return null

  const date = dateOf(startAt)
  const time = inWeek?.allDay ? '' : ` at ${formatTime(startAt, timeZone, use24h)}`
  const isInWeek = date <= habits.weekEnd
  const isLastOne = isInWeek && habit.weeklyTarget === habit.completedThisWeek + 1
  return {
    text: `${isLastOne ? 'One more fits' : 'The next one is'} ${dayText(date, todayIn(nowMs, timeZone))}${time}.`,
    day: isInWeek ? formatDayTitle(date).slice(0, SHORT_NAME_LENGTH) : null,
  }
}

function nextOf(input: AfterCheckInInput): NextUp | null {
  const { nowMs, timeZone, use24h } = input
  const { path } = buildDay({ ...input, date: todayIn(nowMs, timeZone) })
  const step = path.find(({ state }) => state === 'next')
  if (step === undefined) return null
  const { event, icon } = step
  // Today keeps offering one that was missed; it isn't what comes next.
  if (!event.allDay && Date.parse(event.endAt ?? event.startAt) <= nowMs) return null
  return {
    title: event.title,
    timeText: event.allDay ? 'All day' : formatTime(event.startAt, timeZone, use24h),
    icon,
  }
}

export function afterCheckIn(input: AfterCheckInInput): AfterCheckIn {
  return { progress: progressOf(input), again: againOf(input), next: nextOf(input) }
}
