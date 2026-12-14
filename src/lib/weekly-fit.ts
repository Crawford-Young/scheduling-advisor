// Pure weekly-fit derivation (habits) — no server imports.
// "This week" is the Sunday–Saturday week on the VIEWER's own clock, in a
// named IANA zone (#85): these maths run on the server, whose own zone (UTC on
// Cloud Run) is nobody's wall clock, so the zone is always passed in, never read
// from the host. Built on series-generation's zoned wall-clock helpers, so a
// week with a 23 h or 25 h DST day is exactly that long.
import {
  addCalendarDays,
  localWeekday,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'

const DAYS_PER_WEEK = 7

export interface WeeklyFit {
  readonly completed: number
  /** The habit's weekly target; null when none was set. */
  readonly target: number | null
}

/** A habit: a tracked series, whose occurrences count toward its weekly target. */
export interface WeeklyFitHabit {
  readonly id: string
  readonly weeklyTarget: number | null
}

export interface WeeklyFitEvent {
  readonly id: string
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly status: string
}

/** An occurrence the streak reads: it counts only while it is tracked (#798). */
export interface WeeklyStreakEvent extends WeeklyFitEvent {
  readonly tracked: boolean
}

/** A calendar day; `month` is 0-based, as in `Date.UTC`. */
export interface CalendarDay {
  readonly year: number
  readonly month: number
  readonly day: number
}

export interface WeekBounds {
  /** Sunday 00:00 in the zone (inclusive). */
  readonly start: Date
  /** The following Sunday 00:00 in the zone (exclusive). */
  readonly end: Date
}

function zonedMidnight(timeZone: string, { year, month, day }: CalendarDay): Date {
  return wallClockToUtc(timeZone, year, month, day, 0, 0, 0, 0)
}

/** The Sunday–Saturday week, in `timeZone`, that holds the calendar day `day`. */
export function zonedWeekBoundsForDay(timeZone: string, day: CalendarDay): WeekBounds {
  const sunday = addCalendarDays(
    day.year,
    day.month,
    day.day,
    -localWeekday(day.year, day.month, day.day),
  )
  const nextSunday = addCalendarDays(sunday.year, sunday.month, sunday.day, DAYS_PER_WEEK)
  return { start: zonedMidnight(timeZone, sunday), end: zonedMidnight(timeZone, nextSunday) }
}

/** The Sunday–Saturday week, in `timeZone`, that holds the instant `now`. */
export function zonedWeekBounds(now: Date, timeZone: string): WeekBounds {
  return zonedWeekBoundsForDay(timeZone, zonedWallClock(timeZone, now))
}

/**
 * Completed-this-week count for one habit (a tracked series) against its
 * weekly target. Counts events that (a) are the series' occurrences
 * (`seriesId`), (b) are `completed`, and (c) start inside the week, in
 * `timeZone`, that holds `now`. A series' occurrences count whatever their
 * own `tracked` flag says: switching tracking on reaches pending rows only
 * (#798), so a row completed before then still counts this week. The streak
 * (`computeWeeklyStreak`) does not count it.
 */
export function computeWeeklyFit(
  habit: WeeklyFitHabit,
  events: readonly WeeklyFitEvent[],
  now: Date,
  timeZone: string,
): WeeklyFit {
  const { start, end } = zonedWeekBounds(now, timeZone)
  const completed = events.filter(
    (event) =>
      event.seriesId === habit.id &&
      event.status === 'completed' &&
      event.startAt !== null &&
      event.startAt.getTime() >= start.getTime() &&
      event.startAt.getTime() < end.getTime(),
  ).length
  return { completed, target: habit.weeklyTarget }
}

/** The week a target of "none" asks for: at least one completed session. */
const DEFAULT_WEEKLY_GOAL = 1

/** The Sunday–Saturday week, in `timeZone`, just before `week`. */
function previousWeek(week: WeekBounds, timeZone: string): WeekBounds {
  return zonedWeekBounds(new Date(week.start.getTime() - 1), timeZone)
}

/**
 * Consecutive weeks, counting back from the one that holds `now`, in which a
 * habit met its weekly target (one completed session when it has none). The
 * current week joins the streak once met, but a week still under way never
 * breaks it: unmet, the count starts from the week before. Same viewer-zone
 * weeks as `computeWeeklyFit`, but only tracked occurrences count (#798): one
 * done while the series was untracked was not done as a habit.
 */
export function computeWeeklyStreak(
  habit: WeeklyFitHabit,
  events: readonly WeeklyStreakEvent[],
  now: Date,
  timeZone: string,
): number {
  const goal = Math.max(1, habit.weeklyTarget ?? DEFAULT_WEEKLY_GOAL)
  const doneAt = events
    .filter((event) => event.seriesId === habit.id && event.status === 'completed' && event.tracked)
    .flatMap((event) => (event.startAt === null ? [] : [event.startAt.getTime()]))
  const metIn = ({ start, end }: WeekBounds): boolean =>
    doneAt.filter((ms) => ms >= start.getTime() && ms < end.getTime()).length >= goal

  let week = zonedWeekBounds(now, timeZone)
  let streak = metIn(week) ? 1 : 0
  week = previousWeek(week, timeZone)
  // Ends at the first missed week; one with no sessions at all always misses.
  while (metIn(week)) {
    streak += 1
    week = previousWeek(week, timeZone)
  }
  return streak
}
