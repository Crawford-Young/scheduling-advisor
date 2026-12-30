'use client'

import * as React from 'react'
import { findEventButton } from '@/components/calendar/find-event-button'
import { onEventFocusRequest, requestEventFocus, takeEventFocus } from './event-focus-request'

const FIND_INTERVAL_MS = 100
const FIND_ATTEMPTS = 20
// Longer while the address hasn't changed yet: the navigation is still loading.
const NAVIGATION_ATTEMPTS = 100
const DATE_TITLE_BUTTON = 'button[aria-label^="Choose date"]'

interface FocusSearchedEventProps {
  readonly use24h: boolean
}

/**
 * On /calendar: takes the person to the event chosen in search. Waits for the
 * calendar to draw it, then focuses and scrolls to its button, or to the date
 * title when it isn't drawn (folded into Month's "more"). Focus that has moved
 * on is left alone, and so is a page that never gets to that address.
 */
export function FocusSearchedEvent({ use24h }: FocusSearchedEventProps): null {
  React.useEffect(() => {
    let timer: number | undefined
    let unfinished: ReturnType<typeof takeEventFocus> = null
    const unsubscribe = onEventFocusRequest(() => {
      const request = takeEventFocus()
      if (!request) return
      window.clearInterval(timer)
      unfinished = request
      let waits = 0
      let looks = 0
      timer = window.setInterval(() => {
        // Not before the calendar moves: the old range may be about to redraw. The
        // whole query, since another view can already be showing the same date.
        const arrived = window.location.search === `?date=${request.date}`
        if (arrived) looks += 1
        else waits += 1
        const button = arrived ? findEventButton(document, { ...request, use24h }) : null
        if (!button && looks < FIND_ATTEMPTS && waits < NAVIGATION_ATTEMPTS) return
        window.clearInterval(timer)
        unfinished = null
        if (!arrived || document.activeElement !== document.body) return
        const target = button ?? document.querySelector<HTMLElement>(DATE_TITLE_BUTTON)
        target?.scrollIntoView({ block: 'center', inline: 'nearest' })
        target?.focus({ preventScroll: true })
      }, FIND_INTERVAL_MS)
    })
    return () => {
      unsubscribe()
      window.clearInterval(timer)
      // Removed mid-search (React's remount check): the next one carries on.
      if (unfinished) requestEventFocus(unfinished)
    }
  }, [use24h])

  return null
}
