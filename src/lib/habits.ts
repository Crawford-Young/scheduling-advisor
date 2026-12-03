// Pure habit derivation — no server imports. A habit is a tracked series (its
// occurrences count toward it) or a tracked standalone event (it counts
// against itself). Shared by the /habits page, the chat context block and the
// getHabits chat tool, so all three report the same numbers.
import type { SeriesLabelInput } from '@/lib/pattern-label'
import { computeWeeklyFit, type WeeklyFit, type WeeklyFitEvent } from '@/lib/weekly-fit'

export interface HabitSeriesInput extends SeriesLabelInput {
  readonly id: string
  readonly title: string
  readonly tracked: boolean
  readonly weeklyTarget: number | null
}

export interface HabitEventInput extends WeeklyFitEvent {
  readonly title: string
  readonly tracked: boolean
  readonly weeklyTarget: number | null
}

interface HabitBase {
  readonly id: string
  readonly title: string
  readonly fit: WeeklyFit
  /** Earliest start strictly after `now`, or null when none is scheduled. */
  readonly nextStartAt: Date | null
}

export interface SeriesHabit<S> extends HabitBase {
  readonly kind: 'series'
  readonly series: S
}

export interface EventHabit<E> extends HabitBase {
  readonly kind: 'event'
  readonly event: E
}

export type Habit<S, E> = SeriesHabit<S> | EventHabit<E>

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

function isAhead(startAt: Date | null, now: Date): startAt is Date {
  return startAt !== null && startAt.getTime() > now.getTime()
}

/**
 * Every habit the rows describe, sorted by title: one per tracked series and
 * one per tracked standalone event (`seriesId === null`). A tracked series'
 * occurrences are part of their series' habit, never habits of their own.
 */
export function listHabits<S extends HabitSeriesInput, E extends HabitEventInput>(
  series: readonly S[],
  events: readonly E[],
  now: Date,
): Habit<S, E>[] {
  const seriesHabits = series
    .filter((row) => row.tracked)
    .map((row): SeriesHabit<S> => ({
      kind: 'series',
      id: row.id,
      title: row.title,
      series: row,
      fit: computeWeeklyFit({ kind: 'series', ...row }, events, now),
      nextStartAt: nextSeriesStart(row.id, events, now),
    }))
  const eventHabits = events
    .filter((row) => row.tracked && row.seriesId === null)
    .map((row): EventHabit<E> => ({
      kind: 'event',
      id: row.id,
      title: row.title,
      event: row,
      fit: computeWeeklyFit({ kind: 'event', ...row }, events, now),
      nextStartAt: isAhead(row.startAt, now) ? row.startAt : null,
    }))
  return [...seriesHabits, ...eventHabits].sort((a, b) =>
    a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
  )
}
