import type { UseQueryResult } from '@tanstack/react-query'

import { reasonOf, type LoadedHabits, type LoadedSchedule } from './queries'
import type { OlderHabits } from './week-state'

/** Set when the habits are from before a shown week was asked for, and may stay so. */
export function olderHabitsOf(
  habits: UseQueryResult<LoadedHabits>,
  weeks: readonly LoadedSchedule[],
): OlderHabits | null {
  const isOlder = weeks.some((week) => habits.dataUpdatedAt < week.askedAtMs)
  // Loaded ones with newer on their way get no line: it would be gone again at once.
  if (habits.data === undefined || !isOlder) return null
  if (!habits.isError && habits.data.kept !== true) return null
  return {
    loadedAtMs: habits.dataUpdatedAt,
    failed: habits.isError && reasonOf(habits.error) === 'failed',
  }
}

/** Counts as new as the events around them need no line of their own: the events' line is theirs. */
export function countsOlderThan(
  eventsLoadedAtMs: number | null,
  older: OlderHabits | null,
): OlderHabits | null {
  if (older === null || eventsLoadedAtMs === null) return null
  return older.loadedAtMs < eventsLoadedAtMs ? older : null
}
