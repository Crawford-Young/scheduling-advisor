import type { Habits, ScheduleEvent } from '@/pure/types'

/** What `useWeek` hands a screen: the current week and the day before it. */
export type WeekState =
  | { readonly status: 'loading' }
  /** There is nothing to show at all. */
  | {
      readonly status: 'error'
      /** `offline-week`: offline, with another week kept but not this one. */
      readonly reason: 'offline' | 'offline-week' | 'failed'
      readonly retry: () => void
    }
  | {
      readonly status: 'ready'
      readonly events: readonly ScheduleEvent[]
      /** Whatever was loaded last, which can be of an earlier week. */
      readonly habits: Habits | null
      /**
       * `habits` were loaded before the shown week was asked for, and no newer ones are on their
       * way with it: their own last load failed, or the week is the phone's copy too.
       */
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
