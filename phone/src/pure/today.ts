// One day of the loaded week, split into the habit path (tracked events that start on it) and
// the rest, with the texts Today shows and Cy's line, which is built from counts.

import { addDays, localDateOf, todayIn } from './days'
import { formatStartAndLength, formatTime, formatUntil } from './event-time'
import type { Habits, ScheduleEvent } from './types'

/** A habit with a larger weekly target gets the text without bars. */
const MAX_SEGMENTS = 7
const ALL_DAY = 'All day'
const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
]

export type StepState = 'done' | 'next' | 'later' | 'missed' | 'skipped'
export type StepIcon = 'check' | 'dumbbell' | 'repeat' | 'circle'

export interface WeekProgress {
  readonly text: string
  /** How many bars to draw; null for text alone. */
  readonly segments: number | null
  readonly filled: number
}

export interface HabitStep {
  readonly event: ScheduleEvent
  readonly state: StepState
  readonly icon: StepIcon
  readonly timeText: string
  readonly progress: WeekProgress | null
}

export interface RestRow {
  readonly event: ScheduleEvent
  readonly timeText: string
}

export interface Day {
  readonly path: readonly HabitStep[]
  readonly rest: readonly RestRow[]
  readonly line: string
}

export interface DayInput {
  readonly events: readonly ScheduleEvent[]
  readonly habits: Habits | null
  /** The day shown, YYYY-MM-DD. */
  readonly date: string
  readonly nowMs: number
  readonly timeZone: string
  readonly use24h: boolean
}

/** The first and last local dates an event touches. An end at midnight stays on the day before. */
function span(event: ScheduleEvent, timeZone: string): readonly [string, string] {
  const startMs = Date.parse(event.startAt)
  const endMs = event.endAt === null ? startMs : Date.parse(event.endAt)
  return [
    localDateOf(startMs, timeZone),
    localDateOf(Math.max(startMs, endMs - 1), timeZone),
  ] as const
}

function byTime(a: ScheduleEvent, b: ScheduleEvent): number {
  return Number(b.allDay) - Number(a.allDay) || Date.parse(a.startAt) - Date.parse(b.startAt)
}

/** Whether a habit event that starts on the shown day is over. */
function isPast(event: ScheduleEvent, { date, nowMs, timeZone }: DayInput): boolean {
  if (event.allDay) return date < todayIn(nowMs, timeZone)
  return Date.parse(event.endAt ?? event.startAt) <= nowMs
}

/** Today's first unanswered event that isn't over, else its first unanswered one. */
function nextOf(events: readonly ScheduleEvent[], input: DayInput): ScheduleEvent | undefined {
  if (input.date !== todayIn(input.nowMs, input.timeZone)) return undefined
  const open = events.filter((event) => event.checkIn === null && event.status !== 'completed')
  return open.find((event) => !isPast(event, input)) ?? open[0]
}

function stateOf(
  event: ScheduleEvent,
  next: ScheduleEvent | undefined,
  input: DayInput,
): StepState {
  if (event.status === 'completed' || event.checkIn?.answer === 'did') return 'done'
  if (event.checkIn !== null) return 'skipped'
  if (event === next) return 'next'
  return isPast(event, input) ? 'missed' : 'later'
}

function stepText(event: ScheduleEvent, state: StepState, input: DayInput): string {
  const { timeZone, use24h } = input
  const time = (instant: string): string => formatTime(instant, timeZone, use24h)
  switch (state) {
    case 'done':
      // A tick after a "didn't" leaves no time to give.
      return event.checkIn?.answer === 'did' ? `Done at ${time(event.checkIn.checkedInAt)}` : 'Done'
    case 'skipped':
      return 'Not done'
    case 'next':
      return `Next, ${event.allDay ? 'all day' : time(event.startAt)}`
    case 'missed':
      return event.allDay ? ALL_DAY : time(event.startAt)
    case 'later':
      return event.allDay
        ? ALL_DAY
        : formatStartAndLength(event.startAt, event.endAt, timeZone, use24h)
  }
}

function iconOf(event: ScheduleEvent, state: StepState): StepIcon {
  if (state === 'done') return 'check'
  if (event.hasPlan) return 'dumbbell'
  return event.seriesId === null ? 'circle' : 'repeat'
}

/** The habit's count, which the server gives for the current week only. */
function progressOf(event: ScheduleEvent, { habits, date }: DayInput): WeekProgress | null {
  if (habits === null || date < habits.weekStart || date > habits.weekEnd) return null
  const habit = habits.habits.find((candidate) => candidate.id === event.seriesId)
  if (habit === undefined || habit.weeklyTarget === null) return null
  const { weeklyTarget: target, completedThisWeek: count } = habit
  return {
    text: `${count} of ${target} this week`,
    segments: target > MAX_SEGMENTS ? null : target,
    filled: Math.min(count, target),
  }
}

function restText(event: ScheduleEvent, input: DayInput): string {
  const { date, timeZone, use24h } = input
  const [first, last] = span(event, timeZone)
  if (event.allDay) return ALL_DAY
  if (first === date) return formatTime(event.startAt, timeZone, use24h)
  // It began before this day, so it has an end: either beyond the day or on it.
  return last > date ? ALL_DAY : formatUntil(event.endAt!, timeZone, use24h)
}

function counted(count: number): string {
  return NUMBER_WORDS[count] ?? String(count)
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function nextSentence(step: HabitStep, input: DayInput): string {
  const { event } = step
  if (event.allDay) return ` Next is ${event.title}.`
  const time = formatTime(event.startAt, input.timeZone, input.use24h)
  return isPast(event, input)
    ? ` ${event.title} from ${time} is still open.`
    : ` Next is ${event.title} at ${time}.`
}

function lineFor(path: readonly HabitStep[], input: DayInput): string {
  const today = todayIn(input.nowMs, input.timeZone)
  const isToday = input.date === today
  const total = path.length
  const done = path.filter((step) => step.state === 'done').length
  if (total === 0) return isToday ? 'No habits today.' : 'No habits on this day.'
  if (done === total) return isToday ? 'All done for today.' : 'All done that day.'
  if (isToday) {
    const open = total - done - path.filter((step) => step.state === 'skipped').length
    if (open === 0) return 'Nothing left for today.'
    const left = counted(open)
    const counts =
      done === 0
        ? `${capitalized(left)} to go.`
        : `${capitalized(counted(done))} down, ${left} to go.`
    // Today always has a next one while something is unanswered.
    return (
      counts +
      nextSentence(
        path.find((step) => step.state === 'next')!,
        input,
      )
    )
  }
  if (done === 0 && input.date > today) return `${capitalized(counted(total))} planned.`
  if (total === 1) return 'Not done that day.'
  return `${done === 0 ? 'None' : capitalized(counted(done))} of ${counted(total)} done.`
}

export function buildDay(input: DayInput): Day {
  const { events, date, timeZone } = input
  const habitEvents: ScheduleEvent[] = []
  const others: ScheduleEvent[] = []
  for (const event of [...events].sort(byTime)) {
    const [first, last] = span(event, timeZone)
    if (date < first || date > last) continue
    // A habit that ran over from the day before is listed with the rest.
    if (event.tracked && first === date) habitEvents.push(event)
    else others.push(event)
  }
  const next = nextOf(habitEvents, input)
  const path = habitEvents.map((event): HabitStep => {
    const state = stateOf(event, next, input)
    return {
      event,
      state,
      icon: iconOf(event, state),
      timeText: stepText(event, state, input),
      progress: progressOf(event, input),
    }
  })
  const rest = others.map((event): RestRow => ({ event, timeText: restText(event, input) }))
  return { path, rest, line: lineFor(path, input) }
}

/** Every day the events touch, for the dots of the week. */
export function datesWithEvents(
  events: readonly ScheduleEvent[],
  timeZone: string,
): ReadonlySet<string> {
  const dates = new Set<string>()
  for (const event of events) {
    const [first, last] = span(event, timeZone)
    for (let date = first; date <= last; date = addDays(date, 1)) dates.add(date)
  }
  return dates
}

function uncapitalized(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1)
}

/** "Strength at home, next, 5:30 PM, 1 of 3 this week", for a screen reader. */
export function stepLabel({ event, state, timeText, progress }: HabitStep): string {
  const parts = [event.title, uncapitalized(timeText)]
  // To the eye the button under it says so.
  if (state === 'missed') parts.push('not checked in')
  if (progress !== null) parts.push(progress.text)
  return parts.join(', ')
}

/** "Call with a friend, 8:00 PM, fixed", for a screen reader. */
export function restLabel({ event, timeText }: RestRow): string {
  const parts = [event.title, uncapitalized(timeText)]
  if (event.fixed) parts.push('fixed')
  return parts.join(', ')
}
