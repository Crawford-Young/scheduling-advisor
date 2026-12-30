// The texts of the Habits tab, built from the counts and the next start the API gives.

import { addDays, formatDayTitle, localDateOf } from './days'
import { formatTime } from './event-time'
import type { Habit, Habits } from './types'
import { weekProgress, type WeekProgress } from './week-progress'

/** Past this many days ahead, a weekday name could mean two dates. */
const LAST_NAMED_DAY = 6

export interface HabitRow {
  readonly id: string
  readonly title: string
  readonly progress: WeekProgress
  /** Whether the week's target is reached. */
  readonly met: boolean
  readonly nextText: string
  /** The whole row as one sentence, for a screen reader. */
  readonly label: string
}

export interface HabitsView {
  readonly line: string
  readonly rows: readonly HabitRow[]
}

export interface HabitsInput {
  readonly habits: Habits
  /** YYYY-MM-DD in `timeZone`. */
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
}

/** The habit's weekly target; null when it has none. */
function targetOf({ weeklyTarget }: Habit): number | null {
  return weeklyTarget !== null && weeklyTarget > 0 ? weeklyTarget : null
}

/** A list loaded before the week turned over still counts that earlier week. */
function isThisWeek({ habits, today }: HabitsInput): boolean {
  return today >= habits.weekStart && today <= habits.weekEnd
}

function lineFor(input: HabitsInput): string {
  const { habits, weekStart } = input.habits
  const targeted = habits.filter((habit) => targetOf(habit) !== null)
  let done = 0
  let target = 0
  for (const habit of targeted) {
    done += Math.min(habit.completedThisWeek, targetOf(habit)!)
    target += targetOf(habit)!
  }
  const counts =
    targeted.length > 0
      ? `${done} of ${target}`
      : String(habits.reduce((sum, habit) => sum + habit.completedThisWeek, 0))
  const when = isThisWeek(input) ? 'this week' : `the week of ${formatDayTitle(weekStart)}`
  return `${counts} done ${when}.`
}

function dayText(date: string, today: string): string {
  if (date === today) return 'today'
  const title = formatDayTitle(date)
  const isNear = date > today && date <= addDays(today, LAST_NAMED_DAY)
  return isNear ? title.slice(0, title.indexOf(',')) : title
}

function nextTextOf({ nextStartAt }: Habit, input: HabitsInput): string {
  if (nextStartAt === null) return 'Nothing planned next'
  const { today, timeZone, use24h } = input
  const day = dayText(localDateOf(nextStartAt, timeZone), today)
  return `Next: ${day} at ${formatTime(nextStartAt, timeZone, use24h)}`
}

function rowFor(habit: Habit, input: HabitsInput): HabitRow {
  const target = targetOf(habit)
  const met = target !== null && habit.completedThisWeek >= target
  const week = isThisWeek(input) ? 'this week' : 'that week'
  const progress = weekProgress(habit.completedThisWeek, target, week)
  const nextText = nextTextOf(habit, input)
  const next = nextText.charAt(0).toLowerCase() + nextText.slice(1)
  const label = `${habit.title}: ${met ? 'done, ' : ''}${progress.text}, ${next}.`
  return { id: habit.id, title: habit.title, progress, met, nextText, label }
}

export function buildHabits(input: HabitsInput): HabitsView {
  return { line: lineFor(input), rows: input.habits.habits.map((habit) => rowFor(habit, input)) }
}

/** "4:52 PM", with the day when it was not today. */
export function loadedText(
  loadedAtMs: number,
  today: string,
  timeZone: string,
  use24h: boolean,
): string {
  const instant = new Date(loadedAtMs).toISOString()
  const time = formatTime(instant, timeZone, use24h)
  const date = localDateOf(instant, timeZone)
  return date === today ? time : `${time} on ${formatDayTitle(date)}`
}
