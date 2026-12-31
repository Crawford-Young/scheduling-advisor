import type { CalendarRange } from '@/data/calendar-range'
import type { OlderHabits } from '@/data/week-state'
import type { CalendarViewName } from '@/pure/calendar'
import type { EventTime, Slot } from '@/pure/event-times'
import type { Habits, ScheduleEvent } from '@/pure/types'
import type { Moving } from './useMove'

export type { CalendarRange } from '@/data/calendar-range'
export type { CalendarViewName } from '@/pure/calendar'

/** An event that is being made, as its form has it. */
export interface Proposed extends EventTime {
  readonly title: string
}

export interface CalendarProps extends Pick<Moving, 'onDrop' | 'isLocked' | 'sign' | 'unsure'> {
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
  readonly onAdd: () => void
  /** The month in the header was pressed. */
  readonly onPickDate: () => void
  /** A tap on an empty place of the grid. */
  readonly onAddAt: (slot: Slot) => void
  readonly proposed: Proposed | null
}

export interface EventDetailsProps {
  readonly event: ScheduleEvent
  /** Left out until it is loaded, and when there is none. */
  readonly description?: string | null | undefined
  readonly today: string
  readonly timeZone: string
  readonly use24h: boolean
  readonly onOpenSession: (event: ScheduleEvent) => void
  /** Left out while the event is loading. */
  readonly onEdit?: (() => void) | undefined
  readonly onDelete?: (() => void) | undefined
  /** Why it can't be edited now. */
  readonly trouble?: string | null
  readonly onClose: () => void
}
