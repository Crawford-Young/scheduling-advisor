import type { CalendarRange } from '@/data/calendar-range'
import type { OlderHabits } from '@/data/week-state'
import type { CalendarViewName } from '@/pure/calendar'
import type { Habits, ScheduleEvent } from '@/pure/types'

export type { CalendarRange } from '@/data/calendar-range'
export type { CalendarViewName } from '@/pure/calendar'

export interface CalendarProps {
  readonly view: CalendarViewName
  readonly onViewChange: (view: CalendarViewName) => void
  /** YYYY-MM-DD. */
  readonly date: string
  readonly onDateChange: (date: string) => void
  /** Covers the dates of `datesFor(view, date)`, with what began before them and still runs. */
  readonly range: CalendarRange
  readonly today: string
  readonly nowMs: number
  readonly timeZone: string
  readonly use24h: boolean
  readonly habits: Habits | null
  readonly olderHabits: OlderHabits | null
  /** The events are made up, which the header says. */
  readonly demo?: boolean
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
