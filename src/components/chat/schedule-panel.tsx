'use client'
import * as React from 'react'
import { Button, type CalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from '@/components/calendar/client-week-calendar'
import { useUse24h } from '@/components/chat/clock-setting'
import { weekParamFromDate } from '@/lib/calendar-week-param'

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
  /**
   * A day (`YYYY-MM-DD`) of the week the calendar is showing: on mount, after
   * each navigation, and undefined once it is gone. Must keep its identity.
   */
  readonly onDayShown?: (day: string | undefined) => void
  /** The week shown could not be read since the last change; what is drawn stays. */
  readonly outOfDate?: boolean
  readonly onRetry?: () => void
}

export function SchedulePanel({
  state,
  resyncToken,
  onDayShown,
  outOfDate = false,
  onRetry,
}: SchedulePanelProps): React.JSX.Element {
  const use24h = useUse24h()
  // The calendar takes its week from the state once, when it is first drawn.
  const openedOn = React.useRef(state.weekStart)
  React.useEffect(() => {
    onDayShown?.(openedOn.current ?? weekParamFromDate(new Date()))
    return () => onDayShown?.(undefined)
  }, [onDayShown])

  return (
    <div className="border-border flex h-full w-full flex-col overflow-hidden border-l">
      {outOfDate && (
        <div className="border-border flex shrink-0 flex-wrap items-center justify-between gap-x-3 border-b px-3 py-1">
          <p role="alert" className="text-destructive-text text-sm">
            May be out of date.
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 shrink-0"
            onClick={onRetry}
          >
            Try again
          </Button>
        </div>
      )}
      <div className="min-h-0 w-full flex-1 overflow-auto">
        {/* Never remounted by the wrapper; resyncToken re-seeds as before. */}
        <ClientWeekCalendar
          defaultWeekStart={state.weekStart}
          events={state.events}
          resyncToken={resyncToken}
          use24h={use24h}
          onDateChange={(date) => onDayShown?.(weekParamFromDate(date))}
        />
      </div>
    </div>
  )
}
