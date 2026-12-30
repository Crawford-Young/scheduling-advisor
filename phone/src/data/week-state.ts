import type { Habits, ScheduleEvent } from '@/pure/types'

export interface OlderHabits {
  readonly loadedAtMs: number
  /** Their last load failed for a reason other than the network, so trying again may help. */
  readonly failed: boolean
}

/**
 * What `useWeek` hands a screen: the current week, the day before it, and what began earlier and
 * still runs then.
 */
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
      /** Set when `habits` are from before the shown week was asked for, and may stay so. */
      readonly olderHabits: OlderHabits | null
      /** YYYY-MM-DD in `timeZone`. */
      readonly today: string
      readonly nowMs: number
      readonly timeZone: string
      readonly use24h: boolean
      readonly loadedAtMs: number
      /** Why what is shown may be old; `kept` while the first load over the phone's copy runs. */
      readonly stale: 'offline' | 'failed' | 'kept' | null
      readonly truncated: boolean
      /** The days before the week did not load, so what began in them may be missing or old. */
      readonly incomplete: boolean
      /** A pull to refresh is running. */
      readonly refreshing: boolean
      readonly refresh: () => void
    }
