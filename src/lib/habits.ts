// Pure habit derivation — no server imports. A habit is a tracked series; its
// occurrences count toward it. Shared by the chat context block and the getHabits chat tool,
// so both report the same numbers (the Events page derives the same fit from computeWeeklyFit).
import type { SeriesLabelInput } from '@/lib/pattern-label'
import { computeWeeklyFit, type WeeklyFit, type WeeklyFitEvent } from '@/lib/weekly-fit'

export interface HabitSeriesInput extends SeriesLabelInput {
  readonly id: string
  readonly title: string
  readonly tracked: boolean
  readonly weeklyTarget: number | null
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
 */
export function listHabits<S extends HabitSeriesInput>(
  series: readonly S[],
  events: readonly WeeklyFitEvent[],
  now: Date,
  timeZone: string,
): Habit<S>[] {
  return series
    .filter((row) => row.tracked)
    .map((row) => ({
      id: row.id,
      title: row.title,
      series: row,
      fit: computeWeeklyFit(row, events, now, timeZone),
      nextStartAt: nextSeriesStart(row.id, events, now),
    }))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
}
