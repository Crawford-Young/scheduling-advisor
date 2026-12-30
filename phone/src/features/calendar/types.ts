import type { CalendarViewName } from '@/pure/calendar'
import type { Habits, ScheduleEvent } from '@/pure/types'

export type { CalendarViewName } from '@/pure/calendar'

/** The events around the dates on show, and how loading them went. */
export interface CalendarRange {
  readonly status: 'loading' | 'error' | 'ready'
  readonly events: readonly ScheduleEvent[]
  /** Why the events may be old: no connection, or a refresh that did not work. */
  readonly stale: 'offline' | 'failed' | null
  readonly loadedAtMs: number | null
  /** The server held back some events, because there were too many. */
  readonly truncated: boolean
  readonly retry: () => void
  readonly refreshing: boolean
  readonly refresh: () => void
}

export interface CalendarProps {
  readonly view: CalendarViewName
  readonly onViewChange: (view: CalendarViewName) => void
  /** YYYY-MM-DD. */
  readonly date: string
  readonly onDateChange: (date: string) => void
  /** Covers the dates of `datesFor(view, date)` and the day before them. */
  readonly range: CalendarRange
  readonly today: string
  readonly nowMs: number
  readonly timeZone: string
  readonly use24h: boolean
  readonly habits: Habits | null
  readonly onOpenEvent: (event: ScheduleEvent) => void
}

export interface EventDetailsProps {
  readonly event: ScheduleEvent
  /** Left out until it is loaded, and when there is none. */
  readonly description?: string | null | undefined
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
  readonly onOpenSession: (event: ScheduleEvent) => void
  readonly onCheckIn: (event: ScheduleEvent) => void
  readonly onClose: () => void
}
