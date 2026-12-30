import { useQuery } from '@tanstack/react-query'

import type { EventDetail } from '@/pure/types'

import { useData } from './DataProvider'
import { eventQuery, LoadError } from './queries'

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
    enabled: ready,
  })
  const failure = error instanceof LoadError ? error : null

  if (data !== undefined && !failure?.isGone) return { status: 'ready', event: data }
  if (error === null) return { status: 'loading' }
  const isOffline = failure?.kind === 'offline'
  return {
    status: 'error',
    reason: failure?.isGone ? 'gone' : isOffline ? 'offline' : 'failed',
    retry: () => void refetch(),
  }
}
