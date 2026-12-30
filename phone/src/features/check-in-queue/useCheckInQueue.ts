import { useSyncExternalStore } from 'react'

import type { CheckInList, CheckInQueue, RefusedCheckIn } from './check-in-queue'

export interface CheckInQueueView {
  /** Events with a check-in that has not reached the server. */
  readonly waitingCount: number
  /** To be shown until dismissed. */
  readonly refused: readonly RefusedCheckIn[]
  /** Stored check-ins this version of the app can't read. */
  readonly unreadableCount: number
  readonly dismiss: (refusal: RefusedCheckIn) => Promise<void>
}

const NOTHING: CheckInList = { loaded: true, waiting: [], refused: [], unreadable: [] }
const nothing = (): CheckInList => NOTHING
const never = (): (() => void) => () => undefined
const dismissNothing = async (): Promise<void> => undefined

/** Null when signed out and in the demo, which has no queue. */
export function useCheckInQueue(queue: CheckInQueue | null): CheckInQueueView {
  const { waiting, refused, unreadable } = useSyncExternalStore(
    queue?.subscribe ?? never,
    queue?.list ?? nothing,
  )
  return {
    waitingCount: new Set(waiting.map(({ eventId }) => eventId)).size,
    refused,
    unreadableCount: unreadable.length,
    dismiss: queue?.dismiss ?? dismissNothing,
  }
}
