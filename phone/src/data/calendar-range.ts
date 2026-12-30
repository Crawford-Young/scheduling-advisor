import type { ScheduleEvent } from '@/pure/types'

/** The events around the dates on show, and how loading them went. */
export interface CalendarRange {
  readonly status: 'loading' | 'error' | 'ready'
  readonly events: readonly ScheduleEvent[]
  /**
   * Why the events may be old or not there: no connection, or a load that did not work; `kept`
   * while the first load over the phone's copy runs.
   */
  readonly stale: 'offline' | 'failed' | 'kept' | null
  /** Of several weeks, the one loaded longest ago. */
  readonly loadedAtMs: number | null
  /** The server held back some events, because there were too many. */
  readonly truncated: boolean
  /** A week after the first one shown could not be loaded, so its days are bare. */
  readonly partial?: boolean
  readonly retry: () => void
  readonly refreshing: boolean
  readonly refresh: () => void
}
