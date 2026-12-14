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

const PAD_2 = 2

function sundayOf({ year, month, day }: CalendarDay): CalendarDay {
  return addCalendarDays(year, month, day, -localWeekday(year, month, day))
}

function dayKey({ year, month, day }: CalendarDay): string {
  const pad = (n: number): string => String(n).padStart(PAD_2, '0')
  return `${year}-${pad(month + 1)}-${pad(day)}`
}

/** The Sunday–Saturday week, in `timeZone`, that holds the calendar day `day`. */
export function zonedWeekBoundsForDay(timeZone: string, day: CalendarDay): WeekBounds {
  const sunday = sundayOf(day)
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
 * (`weeklyStreakFromCounts`, fed the Events query's `trackedCount`) does not.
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

/**
 * The Sunday–Saturday week, in `timeZone`, that holds `instant`, named by its
 * Sunday as `YYYY-MM-DD` — the key the Events query's per-week counts carry.
 */
export function zonedWeekKey(instant: Date, timeZone: string): string {
  return dayKey(sundayOf(zonedWallClock(timeZone, instant)))
}

/**
 * Consecutive weeks, counting back from the one that holds `now`, in which a
 * habit met its weekly target (one completed session when it has none), read
 * from completed sessions per week (`counts`, keyed by `zonedWeekKey`). The
 * current week joins the streak once met, but a week still under way never
 * breaks it: unmet, the count starts from the week before. Weeks step back by
 * calendar days, so a DST week is still one week.
 */
export function weeklyStreakFromCounts(
  counts: ReadonlyMap<string, number>,
  weeklyTarget: number | null,
  now: Date,
  timeZone: string,
): number {
  const goal = Math.max(1, weeklyTarget ?? DEFAULT_WEEKLY_GOAL)
  const metIn = (sunday: CalendarDay): boolean => (counts.get(dayKey(sunday)) ?? 0) >= goal
  const before = ({ year, month, day }: CalendarDay): CalendarDay =>
    addCalendarDays(year, month, day, -DAYS_PER_WEEK)

  let sunday = sundayOf(zonedWallClock(timeZone, now))
  let streak = metIn(sunday) ? 1 : 0
  sunday = before(sunday)
  // Ends at the first missed week; one with no sessions at all always misses.
  while (metIn(sunday)) {
    streak += 1
    sunday = before(sunday)
  }
  return streak
}
