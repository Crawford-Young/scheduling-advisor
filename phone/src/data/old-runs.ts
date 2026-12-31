import type { CheckInQueue } from '@/features/check-in-queue/check-in-queue'
import { savedAtOf } from '@/features/session/run-store'
import { clearOldRuns, runKeyOf } from '@/storage/kept-runs'
import type { KeyValueStore } from '@/storage/key-value'
import type { CacheMode } from '@/storage/week-cache'

/**
 * Removes, once, the sessions that were left without a check-in long ago. It waits until the
 * check-ins on the phone are read, and leaves the runs of those. Answers how to stop waiting.
 */
export function removeOldRuns(
  store: KeyValueStore,
  mode: CacheMode,
  queue: Pick<CheckInQueue, 'list' | 'subscribe'> | undefined,
): () => void {
  function remove(needed: ReadonlySet<string>): void {
    const isNeeded = (key: string): boolean => needed.has(key)
    void clearOldRuns(store, mode, { nowMs: Date.now(), savedAtOf, isNeeded })
  }

  if (queue === undefined) {
    remove(new Set())
    return () => undefined
  }
  const { list, subscribe } = queue

  function tryNow(): boolean {
    const { loaded, waiting, refused, unreadable } = list()
    if (!loaded) return false
    // One that can't be read may be the check-in of any of them.
    if (unreadable.length === 0) {
      remove(new Set([...waiting, ...refused].map(({ eventId }) => runKeyOf(mode, eventId, null))))
    }
    return true
  }

  if (tryNow()) return () => undefined
  const stop = subscribe(() => {
    if (tryNow()) stop()
  })
  return stop
}
