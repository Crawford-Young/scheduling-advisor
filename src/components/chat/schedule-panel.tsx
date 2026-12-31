'use client'
import * as React from 'react'
import { type CalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from '@/components/calendar/client-week-calendar'
import { useUse24h } from '@/components/chat/clock-setting'

export interface ScheduleState {
  readonly visible: boolean
  /** Absent: the calendar opens on the viewer's current week. */
  readonly weekStart?: string
  readonly events: readonly CalendarEvent[]
}

export interface SchedulePanelProps {
  readonly state: ScheduleState
  /**
   * Identity-changing counter forwarded to `WeekCalendarView.resyncToken`. The
   * library seeds its internal event state once and only re-seeds from the
   * `events` prop when this token's identity changes — so every schedule-state
   * mutation (ghost added/replaced/dropped) must arrive with a fresh token.
   */
  readonly resyncToken?: number
}

export function SchedulePanel({ state, resyncToken }: SchedulePanelProps): React.JSX.Element {
  const use24h = useUse24h()
  return (
    <div className="border-border flex h-full w-full flex-col overflow-hidden border-l">
      <div className="min-h-0 w-full flex-1 overflow-auto">
        {/* Never remounted by the wrapper; resyncToken re-seeds as before. */}
        <ClientWeekCalendar
          defaultWeekStart={state.weekStart}
          events={state.events}
          resyncToken={resyncToken}
          use24h={use24h}
        />
      </div>
    </div>
  )
}
