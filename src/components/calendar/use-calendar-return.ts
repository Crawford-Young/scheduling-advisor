'use client'
import * as React from 'react'
import type { CalendarView } from '@/lib/calendar-view'
import { placeOf, returnTo, type CalendarPlace } from './calendar-focus'

export interface CalendarReturn {
  /** Told which view and date the calendar is drawing; see `FollowCalendar`. */
  readonly follow: (view: CalendarView, anchor: Date) => void
  /** Puts focus back once a question has closed and left the page. */
  readonly restore: () => void
  /** Pass as a dialog content's `onCloseAutoFocus`. */
  readonly onCloseAutoFocus: (event: Event) => void
}

/**
 * The calendar's questions open from popovers, drags and shortcuts, so what
 * asked is often gone when they close. This keeps the last place focused outside
 * any overlay and goes back there.
 */
export function useCalendarReturn(): CalendarReturn {
  const shownRef = React.useRef<readonly [CalendarView, Date] | null>(null)
  const placeRef = React.useRef<CalendarPlace | null>(null)

  const follow = React.useCallback((view: CalendarView, anchor: Date): void => {
    shownRef.current = [view, anchor]
  }, [])

  React.useEffect(() => {
    const note = (event: FocusEvent): void => {
      if (shownRef.current === null) return
      const place = placeOf(event.target as Element, ...shownRef.current)
      if (place) placeRef.current = place
    }
    document.addEventListener('focusin', note)
    return () => document.removeEventListener('focusin', note)
  }, [])

  const restore = React.useCallback((): void => {
    if (placeRef.current && shownRef.current) returnTo(placeRef.current, ...shownRef.current)
  }, [])

  const onCloseAutoFocus = React.useCallback(
    (event: Event): void => {
      event.preventDefault()
      restore()
    },
    [restore],
  )

  return { follow, restore, onCloseAutoFocus }
}

interface FollowCalendarProps {
  readonly follow: CalendarReturn['follow']
  readonly view: CalendarView
  readonly anchor: Date
}

/** Sits beside the grid, the only place the drawn view and date are known. */
export function FollowCalendar({ follow, view, anchor }: FollowCalendarProps): null {
  React.useEffect(() => follow(view, anchor), [follow, view, anchor])
  return null
}
