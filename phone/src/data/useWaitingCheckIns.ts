import { notifyManager, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo, useSyncExternalStore } from 'react'

import type { Habits, ScheduleEvent } from '@/pure/types'

import {
  countChanges,
  withCheckIn,
  withCounts,
  type CountChanges,
  type EventCheckIn,
} from './check-in-changes'
import { useData } from './DataProvider'

const NONE: readonly EventCheckIn[] = []
const none = (): readonly EventCheckIn[] => NONE
const never = (): (() => void) => () => undefined

/** The check-ins that wait to be sent, to lay over what is loaded. The demo has none. */
export function useLaidCheckIns(): readonly EventCheckIn[] {
  const { checkIns } = useData()
  return useSyncExternalStore(checkIns?.subscribe ?? never, checkIns?.laid ?? none)
}

/** The ids of the events that have one. */
export function useWaitingEvents(): ReadonlySet<string> {
  const laid = useLaidCheckIns()
  return useMemo(() => new Set(laid.map(({ eventId }) => eventId)), [laid])
}

/** The events with the waiting check-ins in them. The same list while nothing changes. */
export function useLaidEvents(events: readonly ScheduleEvent[]): readonly ScheduleEvent[] {
  const laid = useLaidCheckIns()
  return useMemo(() => {
    const byEvent = new Map(laid.map(({ eventId, checkIn }) => [eventId, checkIn]))
    return events.map((event) => {
      const checkIn = byEvent.get(event.id)
      return checkIn === undefined ? event : withCheckIn(event, checkIn)
    })
  }, [laid, events])
}

/** The habits with the waiting check-ins counted. The same object while nothing changes. */
export function useCountedHabits<T extends Habits>(habits: T | undefined): T | undefined {
  const { mode } = useData()
  const client = useQueryClient()
  const laid = useLaidCheckIns()
  // From the queries and not from the week alone: which habit it is, any loaded event may say.
  const subscribe = useCallback(
    // Batched, because another screen can add its query to the cache while it is being drawn.
    (listener: () => void) => client.getQueryCache().subscribe(notifyManager.batchCalls(listener)),
    [client],
  )
  const changes = useSyncExternalStore(subscribe, () =>
    JSON.stringify(habits === undefined ? {} : countChanges(client, mode, habits, laid)),
  )
  return useMemo(
    () => habits && withCounts(habits, JSON.parse(changes) as CountChanges),
    [habits, changes],
  )
}
