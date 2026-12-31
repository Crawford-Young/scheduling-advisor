import { z } from 'zod'

export const SEARCH_QUERY_MIN_LENGTH = 2
export const SEARCH_QUERY_MAX_LENGTH = 100
/** How many results each group of the global search returns at most. */
export const GROUP_RESULT_LIMIT = 8

export const globalSearchSchema = z.object({
  query: z
    .string()
    .trim()
    // `.min` counts characters, the search boxes `.length`: one emoji is 1 and 2.
    .refine((query) => query.length >= SEARCH_QUERY_MIN_LENGTH, 'Type a longer search.')
    .max(SEARCH_QUERY_MAX_LENGTH),
  // Caller intent for user search only (the add-friend dialog): drop the
  // viewer's own row server-side. Ignored by the events/habits groups.
  excludeSelf: z.boolean().optional(),
})

export interface EventSearchResult {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly location: string | null
}

/** A habit (tracked series) match. */
export interface HabitSearchResult {
  readonly id: string
  readonly title: string
}

export interface ReflectionSearchResult {
  readonly id: string
  readonly title: string
}

export interface GlobalSearchData {
  readonly events: readonly EventSearchResult[]
  readonly habits: readonly HabitSearchResult[]
  readonly reflections: readonly ReflectionSearchResult[]
}
