import { useSyncExternalStore } from 'react'

import type { CheckInList, CheckInQueue, RefusedCheckIn } from './check-in-queue'

export interface CheckInQueueView {
  /** False until the phone's storage has been read: the counts then say nothing. */
  readonly loaded: boolean
  /** Events with a check-in that has not reached the server. */
  readonly waitingCount: number
  /** Those of them whose answers could not be read for a day or more. They are still sent. */
  readonly stuckCount: number
  /** To be shown until dismissed. */
  readonly refused: readonly RefusedCheckIn[]
  /**
   * Pieces of the store this version of the app can't read. Not a number to show: a whole damaged
   * list counts as one, however many check-ins it holds.
   */
  readonly unreadableCount: number
  readonly dismiss: (refusal: RefusedCheckIn) => Promise<void>
  /** Forgets the check-ins `unreadableCount` counts, and nothing else. */
  readonly dismissUnreadable: () => Promise<void>
}

const NOTHING: CheckInList = { loaded: true, waiting: [], refused: [], unreadable: [] }
const nothing = (): CheckInList => NOTHING
const never = (): (() => void) => () => undefined
const dismissNothing = (): Promise<void> => Promise.resolve()

/** Null when signed out and in the demo, which has no queue. */
export function useCheckInQueue(queue: CheckInQueue | null): CheckInQueueView {
  const { loaded, waiting, refused, unreadable } = useSyncExternalStore(
    queue?.subscribe ?? never,
    queue?.list ?? nothing,
  )
  return {
    loaded,
    waitingCount: new Set(waiting.map(({ eventId }) => eventId)).size,
    stuckCount: waiting.filter(({ stuck }) => stuck).length,
    refused,
    unreadableCount: unreadable.length,
    dismiss: queue?.dismiss ?? dismissNothing,
    dismissUnreadable: queue?.dismissUnreadable ?? dismissNothing,
  }
}
