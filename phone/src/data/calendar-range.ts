import type { ScheduleEvent } from '@/pure/types'

/** The events around the dates on show, and how loading them went. */
export interface CalendarRange {
  /** `ready` as soon as one of the weeks is there. */
  readonly status: 'loading' | 'error' | 'ready'
  readonly events: readonly ScheduleEvent[]
  /**
   * Why the events may be old or not there: no connection, or a load that did not work; `kept`
   * while the first load over the phone's copy runs.
   */
  readonly stale: 'offline' | 'failed' | 'kept' | null
  /** Of several weeks, the one loaded longest ago; null only while there is none. */
  readonly loadedAtMs: number | null
  /** The server held back some events, because there were too many. */
  readonly truncated: boolean
  /** The days before a week did not load, so what began in them may be missing or old. */
  readonly incomplete: boolean
  /** One of two weeks is not there, so its days are bare: on its way, or it did not load. */
  readonly partial: 'loading' | 'failed' | null
  readonly retry: () => void
  readonly refreshing: boolean
  readonly refresh: () => void
}
