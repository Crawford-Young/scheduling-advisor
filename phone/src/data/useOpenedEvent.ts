import { notifyManager, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState, useSyncExternalStore } from 'react'

import type { ScheduleEvent } from '@/pure/types'

import { useData } from './DataProvider'
import { wouldBring, type LoadedSchedule } from './queries'
import { joined } from './useCalendarRange'

export interface OpenedEvent {
  /** As the loaded weeks have it now; null when none is open, or it is gone. */
  readonly event: ScheduleEvent | null
  readonly open: (event: ScheduleEvent) => void
  readonly close: () => void
}

/** The event whose details are open, read from every loaded week, on show or not. */
export function useOpenedEvent(): OpenedEvent {
  const { mode } = useData()
  const client = useQueryClient()
  const [last, open] = useState<ScheduleEvent | null>(null)

  const subscribe = useCallback(
    (onChange: () => void) => client.getQueryCache().subscribe(notifyManager.batchCalls(onChange)),
    [client],
  )
  const event = useSyncExternalStore(subscribe, (): ScheduleEvent | null => {
    if (last === null) return null
    const weeks = client
      .getQueryCache()
      .findAll({ queryKey: ['week', mode] })
      .map(({ state }) => ({
        data: state.data as LoadedSchedule | undefined,
        dataUpdatedAt: state.dataUpdatedAt,
      }))
    const found = joined(weeks).find(({ id }) => id === last.id)
    if (found !== undefined) return found
    const isGone = weeks.some(({ data }) => data !== undefined && wouldBring(data, last))
    return isGone ? null : last
  })
  // The last known copy, and nothing once it is gone, so it does not open again by itself.
  if (event !== last) open(event)

  const close = useCallback((): void => open(null), [])
  return { event, open, close }
}
