// Pure habit derivation — no server imports. A habit is a tracked series; its
// occurrences count toward it. Shared by the chat context block and the getHabits chat tool,
// so both report the same numbers (the Events page derives the same fit from computeWeeklyFit).
import { formatSeriesLabel, type SeriesLabelInput } from '@/lib/pattern-label'
import { mergeRoots } from '@/lib/series-merge'
import { computeWeeklyFit, type WeeklyFit, type WeeklyFitEvent } from '@/lib/weekly-fit'

export interface HabitSeriesInput extends SeriesLabelInput {
  readonly id: string
  readonly title: string
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  /** The series it was merged into (cybond-specs#57); null or absent when it stands alone. */
  readonly mergedIntoId?: string | null
}

/** One habit: a tracked series, with its this-week fit and next session. */
export interface Habit<S> {
  readonly id: string
  readonly title: string
  readonly series: S
  readonly fit: WeeklyFit
  /** Earliest start strictly after `now`, or null when none is scheduled. */
  readonly nextStartAt: Date | null
}

/** Earliest strictly-future start among `seriesId`'s occurrences, or null. */
export function nextSeriesStart(
  seriesId: string,
  events: readonly WeeklyFitEvent[],
  now: Date,
): Date | null {
  let next: Date | null = null
  for (const event of events) {
    if (event.seriesId !== seriesId || event.startAt === null) continue
    if (event.startAt.getTime() <= now.getTime()) continue
    if (next === null || event.startAt.getTime() < next.getTime()) next = event.startAt
  }
  return next
}

/**
 * Every habit the rows describe, sorted by title: one per tracked series. A
 * habit is a tracked SERIES (director decision, habits slice 2) — a tracked
 * event with no series, such as an occurrence kept after its series was
 * deleted, is never a habit of its own. `timeZone` is the viewer's IANA zone
 * (`getViewerTimeZone`): "this week" is their Sunday–Saturday, not the host's.
 * A series merged into another is no habit of its own: its occurrences count
 * toward the series it was merged up into (cybond-specs#57).
 */
export function listTrackedSeries<S extends HabitSeriesInput>(
  series: readonly S[],
  events: readonly WeeklyFitEvent[],
  now: Date,
  timeZone: string,
): Habit<S>[] {
  const roots = mergeRoots(series)
  const rolledUp = events.map((event) => {
    const root = event.seriesId === null ? undefined : roots.get(event.seriesId)
    return root === undefined ? event : { ...event, seriesId: root }
  })
  return series
    .filter((row) => row.tracked && roots.get(row.id) === row.id)
    .map((row) => ({
      id: row.id,
      title: row.title,
      series: row,
      fit: computeWeeklyFit(row, rolledUp, now, timeZone),
      nextStartAt: nextSeriesStart(row.id, rolledUp, now),
    }))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
}

// A model reads habit patterns in compact 24-hour form.
const HABIT_LABEL_USE_24H = true

/** One habit (a tracked series) as a tool reports it: plain JSON for a model. */
export interface HabitToolSummary {
  readonly id: string
  readonly title: string
  readonly pattern: string
  readonly weeklyTarget: number | null
  readonly completedThisWeek: number
  readonly nextEventAt: string | null
}

/** A habit as Cy's getHabits tool and the MCP read core both report it. */
export function toHabitToolSummary<S extends HabitSeriesInput>(habit: Habit<S>): HabitToolSummary {
  return {
    id: habit.id,
    title: habit.title,
    pattern: formatSeriesLabel(habit.series, HABIT_LABEL_USE_24H),
    weeklyTarget: habit.fit.target,
    completedThisWeek: habit.fit.completed,
    nextEventAt: habit.nextStartAt?.toISOString() ?? null,
  }
}
