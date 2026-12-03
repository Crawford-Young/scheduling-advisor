// Pure weekly-fit derivation (habits) — no server imports.
// `localWeekBounds` reads the LOCAL wall-clock calendar via Date getters only
// (getFullYear/getMonth/getDate/getDay — never UTC): the invariant this file
// serves is "this week" as the user experiences it on their own clock, not a
// UTC-day boundary that can roll over hours before/after local midnight.

const DAYS_PER_WEEK = 7

export interface WeeklyFit {
  readonly completed: number
  /** The habit's weekly target; null when none was set. */
  readonly target: number | null
}

/**
 * A habit: a tracked series (its occurrences count) or a tracked standalone
 * event (it counts against itself).
 */
export interface WeeklyFitHabit {
  readonly kind: 'series' | 'event'
  readonly id: string
  readonly weeklyTarget: number | null
}

export interface WeeklyFitEvent {
  readonly id: string
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly status: string
}

/** Local Sunday 00:00 (inclusive) through the following Sunday 00:00 (exclusive). */
export function localWeekBounds(now: Date): { readonly start: Date; readonly end: Date } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay())
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + DAYS_PER_WEEK)
  return { start, end }
}

function belongsTo(habit: WeeklyFitHabit, event: WeeklyFitEvent): boolean {
  return habit.kind === 'series' ? event.seriesId === habit.id : event.id === habit.id
}

/**
 * Completed-this-week count for one habit against its weekly target. Counts
 * events that (a) belong to the habit — a series' occurrences by `seriesId`, or
 * the standalone event itself — (b) are `completed`, and (c) start inside the
 * local week computed from `now`. A series' occurrences count whatever their
 * own `tracked` flag says: tracking is a fill field, so occurrences generated
 * before tracking was switched on still belong to the habit.
 */
export function computeWeeklyFit(
  habit: WeeklyFitHabit,
  events: readonly WeeklyFitEvent[],
  now: Date,
): WeeklyFit {
  const { start, end } = localWeekBounds(now)
  const completed = events.filter(
    (event) =>
      belongsTo(habit, event) &&
      event.status === 'completed' &&
      event.startAt !== null &&
      event.startAt.getTime() >= start.getTime() &&
      event.startAt.getTime() < end.getTime(),
  ).length
  return { completed, target: habit.weeklyTarget }
}
