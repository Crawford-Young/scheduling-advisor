import type { Habits, ScheduleEvent } from '@/pure/types'

export interface KeptHabits {
  readonly habits: Habits
  readonly habitsError: 'offline' | 'failed' | null
  readonly habitsLoadedAtMs: number
  readonly use24h: boolean
}

/** What `useWeek` hands a screen: the current week and the day before it. */
export type WeekState =
  | { readonly status: 'loading' }
  /** There is nothing to show at all. */
  | {
      readonly status: 'error'
      /** `offline-week`: offline, with another week kept but not this one. */
      readonly reason: 'offline' | 'offline-week' | 'failed'
      readonly retry: () => void
      /** Habits loaded before, which are still worth showing. */
      readonly keptHabits?: KeptHabits
    }
  | {
      readonly status: 'ready'
      readonly events: readonly ScheduleEvent[]
      /** Whatever was loaded last, which can be of an earlier week. */
      readonly habits: Habits | null
      /** Why the last load of the habits failed; with no habits and none, they are on their way. */
      readonly habitsError: 'offline' | 'failed' | null
      /** When `habits` were loaded, which can be before the week was. */
      readonly habitsLoadedAtMs: number
      /** `habits` are of an earlier load than the shown week, not just waiting for the rest of this one. */
      readonly habitsAreOlder: boolean
      /** YYYY-MM-DD in `timeZone`. */
      readonly today: string
      readonly nowMs: number
      readonly timeZone: string
      readonly use24h: boolean
      readonly loadedAtMs: number
      /** Why what is shown may be old; `kept` while the first load over the phone's copy runs. */
      readonly stale: 'offline' | 'failed' | 'kept' | null
      readonly truncated: boolean
      /** A pull to refresh is running. */
      readonly refreshing: boolean
      readonly refresh: () => void
    }
