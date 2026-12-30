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
  if (!isOlder || !(habits.isError || habits.data?.kept === true)) return null
  return {
    loadedAtMs: habits.dataUpdatedAt,
    failed: habits.isError && reasonOf(habits.error) === 'failed',
  }
}
