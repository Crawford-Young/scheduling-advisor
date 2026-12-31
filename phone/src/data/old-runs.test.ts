import type { CheckInList } from '@/features/check-in-queue/check-in-queue'
import { createMemoryStore } from '@/storage/key-value'
import { keepRun, runKeyOf } from '@/storage/kept-runs'

import { removeOldRuns } from './old-runs'

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0))

const OLD_MS = Date.now() - 31 * 24 * 60 * 60 * 1000
const EMPTY: CheckInList = { loaded: true, waiting: [], refused: [], unreadable: [] }
const keyOf = (eventId: string): string => runKeyOf('live', eventId, null)

async function withOldRuns(...eventIds: readonly string[]) {
  const store = createMemoryStore()
  for (const eventId of eventIds) {
    await keepRun(store, keyOf(eventId), JSON.stringify({ savedAtMs: OLD_MS }))
  }
  return { store, isKept: async (id: string) => (await store.getItem(keyOf(id))) !== null }
}

/** A queue whose list the test sets. */
function queueOf(first: CheckInList) {
  let list = first
  const listeners = new Set<() => void>()
  return {
    listeners,
    list: () => list,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    set(next: CheckInList) {
      list = next
      listeners.forEach((listener) => listener())
    },
  }
}

const entry = (eventId: string) => ({ eventId }) as never

describe('removeOldRuns', () => {
  it('leaves the runs of check-ins that wait or were refused', async () => {
    const { store, isKept } = await withOldRuns('waits', 'refused', 'left')
    const list = { ...EMPTY, waiting: [entry('waits')], refused: [entry('refused')] }
    removeOldRuns(store, 'live', queueOf(list))
    await nextTick()
    expect(await isKept('left')).toBe(false)
    expect(await isKept('waits')).toBe(true)
    expect(await isKept('refused')).toBe(true)
  })

  it('waits until the check-ins have been read, and then does it once', async () => {
    const { store, isKept } = await withOldRuns('waits', 'left')
    const queue = queueOf({ ...EMPTY, loaded: false })
    removeOldRuns(store, 'live', queue)
    queue.set({ ...EMPTY, loaded: false })
    await nextTick()
    expect(await isKept('left')).toBe(true)

    queue.set({ ...EMPTY, waiting: [entry('waits')] })
    queue.set(EMPTY)
    await nextTick()
    expect(await isKept('left')).toBe(false)
    expect(await isKept('waits')).toBe(true)
    expect(queue.listeners.size).toBe(0)
  })

  it('removes none while a check-in cannot be read: it may be that of any of them', async () => {
    const { store, isKept } = await withOldRuns('left')
    removeOldRuns(store, 'live', queueOf({ ...EMPTY, unreadable: [entry('left')] }))
    await nextTick()
    expect(await isKept('left')).toBe(true)
  })

  it('stops waiting when asked to, and needs no queue in the demo', async () => {
    const { store, isKept } = await withOldRuns('left')
    const queue = queueOf({ ...EMPTY, loaded: false })
    removeOldRuns(store, 'live', queue)()
    queue.set(EMPTY)
    await nextTick()
    expect(await isKept('left')).toBe(true)

    removeOldRuns(store, 'live', undefined)
    await nextTick()
    expect(await isKept('left')).toBe(false)
  })
})
