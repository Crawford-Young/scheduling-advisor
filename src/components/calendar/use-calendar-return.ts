'use client'
import * as React from 'react'
import type { CalendarView } from '@/lib/calendar-view'
import { useAnnouncement } from '@/components/common/use-announcement'
import { placeOf, returnOnceFewer, returnTo, type CalendarPlace } from './calendar-focus'

export interface CalendarReturn {
  /** Told which view and date the calendar is drawing; see `FollowCalendar`. */
  readonly follow: (view: CalendarView, anchor: Date) => void
  /** Puts focus back once a question has closed and left the page. */
  readonly restore: () => void
  /** Pass as a dialog content's `onCloseAutoFocus`. */
  readonly onCloseAutoFocus: (event: Event) => void
  /** For the calendar's live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  readonly announce: (text: string) => void
  /** Empties that region, only while this text is still what it says. */
  readonly retract: (text: string) => void
  /** Call while a selection's deleted events are still drawn. */
  readonly eventsDeleted: (count: number) => void
}

/**
 * The calendar's questions open from popovers, drags and shortcuts, so what
 * asked is often gone when they close. This keeps the last place focused outside
 * any overlay and goes back there.
 */
export function useCalendarReturn(): CalendarReturn {
  const shownRef = React.useRef<readonly [CalendarView, Date] | null>(null)
  const placeRef = React.useRef<CalendarPlace | null>(null)
  // The last event focused: where a selection was, once its toolbar took focus.
  const eventIndexRef = React.useRef(-1)
  const byPointerRef = React.useRef(false)
  const stopWaitingRef = React.useRef<(() => void) | null>(null)
  const { announcement, announce, retract } = useAnnouncement()

  const follow = React.useCallback((view: CalendarView, anchor: Date): void => {
    shownRef.current = [view, anchor]
  }, [])

  React.useEffect(() => {
    const note = (event: FocusEvent): void => {
      if (shownRef.current === null) return
      const place = placeOf(event.target as Element, ...shownRef.current)
      if (place === null) return
      placeRef.current = place
      if (place.index >= 0) eventIndexRef.current = place.index
    }
    const pointer = (): void => void (byPointerRef.current = true)
    const keyboard = (): void => void (byPointerRef.current = false)
    document.addEventListener('focusin', note)
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', keyboard, true)
    return () => {
      document.removeEventListener('focusin', note)
      document.removeEventListener('pointerdown', pointer, true)
      document.removeEventListener('keydown', keyboard, true)
      stopWaitingRef.current?.()
    }
  }, [])

  const restore = React.useCallback((): void => {
    if (placeRef.current && shownRef.current) {
      returnTo(placeRef.current, ...shownRef.current, byPointerRef.current)
    }
  }, [])

  function eventsDeleted(count: number): void {
    announce(`Deleted ${count} ${count === 1 ? 'event' : 'events'}.`)
    if (shownRef.current === null) return
    stopWaitingRef.current?.()
    stopWaitingRef.current = returnOnceFewer(
      eventIndexRef.current,
      ...shownRef.current,
      byPointerRef.current,
    )
  }

  const onCloseAutoFocus = React.useCallback(
    (event: Event): void => {
      event.preventDefault()
      restore()
    },
    [restore],
  )

  return { follow, restore, onCloseAutoFocus, announcement, announce, retract, eventsDeleted }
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
