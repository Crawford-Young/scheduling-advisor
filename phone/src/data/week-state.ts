import type { Habits, ScheduleEvent } from '@/pure/types'

/** What `useWeek` hands a screen: the current week and the day before it. */
export type WeekState =
  | { readonly status: 'loading' }
  /** There is nothing to show at all. */
  | {
      readonly status: 'error'
      readonly reason: 'offline' | 'failed'
      readonly retry: () => void
    }
  | {
      readonly status: 'ready'
      readonly events: readonly ScheduleEvent[]
      readonly habits: Habits | null
      /** YYYY-MM-DD in `timeZone`. */
      readonly today: string
      readonly nowMs: number
      readonly timeZone: string
      readonly use24h: boolean
      readonly loadedAtMs: number
      /** Why what is shown may be old. */
      readonly stale: 'offline' | 'failed' | null
      readonly truncated: boolean
      /** A pull to refresh is running. */
      readonly refreshing: boolean
      readonly refresh: () => void
    }
