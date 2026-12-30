import type { Habits } from '@/pure/types'

export interface HabitsProps {
  readonly status: 'loading' | 'error' | 'ready'
  readonly habits: Habits | null
  /** Why the list may be old, or why there is none; null when it is fresh. */
  readonly stale: 'offline' | 'failed' | 'kept' | null
  /** When `habits` were loaded; read only with them. */
  readonly loadedAtMs: number
  readonly refreshing: boolean
  readonly refresh: () => void
  /** YYYY-MM-DD in `timeZone`. */
  readonly today: string
  readonly timeZone: string
  readonly nowMs: number
  readonly use24h: boolean
  readonly demo?: boolean
}
