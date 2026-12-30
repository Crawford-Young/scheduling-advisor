import type { EventDetail } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

/** What the check-in form starts from. */
export interface FinishedRun {
  readonly routeId: string
  /** The exercises ticked during the session, in the plan's order. */
  readonly doneItemIds: readonly string[]
}

export interface SessionProps {
  readonly event: EventDetail
  readonly timeZone: string
  readonly use24h: boolean
  /** Keeps a running session across a restart. */
  readonly store: KeyValueStore
  /** Unique per mode, account and event. */
  readonly runKey: string
  readonly onBack: () => void
  readonly onFinish: (run: FinishedRun) => void
}
