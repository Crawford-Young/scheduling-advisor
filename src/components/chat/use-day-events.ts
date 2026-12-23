'use client'
import * as React from 'react'
import { getEventsForDay, getEventsForWeek } from '@/server/actions/day-events'
import { localDayRange, localWeekRange, type DayRange } from '@/lib/chat/day-range'
import { noticeActionError } from '@/lib/action-error-notice'
import type { DayEvent } from '@/components/chat/day-proposal-preview'

/** The state of one lookup: pending, failed, or the events of its day or week. */
export type DayLookup = DayLookupLoading | DayLookupFailed | DayLookupReady

interface DayLookupLoading {
  readonly status: 'loading'
}

interface DayLookupFailed {
  readonly status: 'failed'
}

interface DayLookupReady {
  readonly status: 'ready'
  readonly events: readonly DayEvent[]
}

export interface DayEvents {
  /** The browser's local day or week from `date` on, the range the lookup was sent. */
  readonly range: DayRange
  readonly lookup: DayLookup
}

interface Settled {
  readonly range: DayRange
  readonly lookup: DayLookup
}

const LOADING: DayLookup = { status: 'loading' }

/**
 * Looks up the caller's events on the browser's local day `date` (`YYYY-MM-DD`),
 * or on the seven local days from it on, ONCE per date and span (cybond-specs#9):
 * a card picks its span here, so it can never send both reads. The range is
 * computed in the browser, because only the browser knows the viewer's zone; the
 * proposal card and its preview both read this one result. A settled result
 * belongs to the range it was fetched for, so a new date reads as loading until
 * its own lookup lands.
 */
export function useDayEvents(date: string, span: 'day' | 'week' = 'day'): DayEvents {
  const isWeek = span === 'week'
  const range = React.useMemo(
    () => (isWeek ? localWeekRange(date) : localDayRange(date)),
    [date, isWeek],
  )
  return { range, lookup: useRangeLookup(range, isWeek ? getEventsForWeek : getEventsForDay) }
}

/** The week's lookup alone: a habit's first week. */
export function useWeekEvents(date: string): DayLookup {
  return useDayEvents(date, 'week').lookup
}

/** One read per `range` object, so the caller memoises it. `read` is a server action. */
function useRangeLookup(range: DayRange, read: typeof getEventsForDay): DayLookup {
  const [settled, setSettled] = React.useState<Settled | null>(null)

  React.useEffect(() => {
    let active = true
    read(range)
      .then((events) => {
        if (active) setSettled({ range, lookup: { status: 'ready', events } })
      })
      .catch((error: unknown) => {
        noticeActionError(error)
        if (active) setSettled({ range, lookup: { status: 'failed' } })
      })
    return () => {
      active = false
    }
  }, [range, read])

  return settled?.range === range ? settled.lookup : LOADING
}
