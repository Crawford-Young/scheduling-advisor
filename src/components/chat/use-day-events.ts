'use client'
import * as React from 'react'
import { getEventsForDay, getEventsForWeek } from '@/server/actions/day-events'
import { localDayRange, localWeekRange, type DayRange } from '@/lib/chat/day-range'
import { noticeActionError } from '@/lib/action-error-notice'
import type { DayEvent } from '@/components/chat/day-proposal-preview'

/** The state of one day lookup: pending, failed, or the day's events. */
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
  /** The browser's local day for `date`, the range the lookup was sent. */
  readonly range: DayRange
  readonly lookup: DayLookup
}

interface Settled {
  readonly range: DayRange
  readonly lookup: DayLookup
}

const LOADING: DayLookup = { status: 'loading' }

/**
 * Looks up the caller's events on the browser's local day `date` (`YYYY-MM-DD`)
 * ONCE per date (cybond-specs#9). The range is computed here, in the browser,
 * because only the browser knows the viewer's zone; the proposal card and the
 * day preview both read this one result. A settled result belongs to the range
 * it was fetched for, so a new date reads as loading until its own lookup lands.
 */
export function useDayEvents(date: string): DayEvents {
  const range = React.useMemo(() => localDayRange(date), [date])
  return { range, lookup: useRangeLookup(range, getEventsForDay) }
}

/** The same lookup over the seven local days from `date` on: a habit's first week. */
export function useWeekEvents(date: string): DayLookup {
  const range = React.useMemo(() => localWeekRange(date), [date])
  return useRangeLookup(range, getEventsForWeek)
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
