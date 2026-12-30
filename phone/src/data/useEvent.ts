import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { EventDetail } from '@/pure/types'

import { withCheckIn } from './check-in-changes'
import { useData } from './DataProvider'
import { isDeleted } from './event-changes'
import { eventQuery, LoadError } from './queries'
import { useLaidCheckIns } from './useWaitingCheckIns'

export type EventState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'error'
      /** `gone`: the event does not exist any more, also when it was loaded before. */
      readonly reason: 'offline' | 'failed' | 'gone'
      readonly retry: () => void
    }
  | { readonly status: 'ready'; readonly event: EventDetail }

/** One event with its plan. A failed reload keeps the one already loaded. */
export function useEvent(eventId: string): EventState {
  const { mode, source, ready } = useData()
  const { data, error, refetch } = useQuery({
    ...eventQuery({ mode, source }, eventId),
    // What was deleted is not asked for again: that would show a loading shape, or "offline".
    enabled: ({ state }) => ready && !isDeleted(state.error),
  })
  const waiting = useLaidCheckIns().find((one) => one.eventId === eventId)?.checkIn
  // The same object while nothing changes: a screen may keep it.
  const event = useMemo(
    () => data && (waiting ? withCheckIn(data, waiting) : data),
    [data, waiting],
  )
  const failure = error instanceof LoadError ? error : null

  if (event !== undefined && !failure?.isGone) return { status: 'ready', event }
  if (error === null) return { status: 'loading' }
  const isOffline = failure?.kind === 'offline'
  return {
    status: 'error',
    reason: failure?.isGone ? 'gone' : isOffline ? 'offline' : 'failed',
    retry: () => void refetch(),
  }
}
