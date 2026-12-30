import { create, type StoreApi, type UseBoundStore } from 'zustand'

import { createAsyncStorageStore, type KeyValueStore } from '@/storage/key-value'
import { clearRuns } from '@/storage/kept-runs'
import { createWeekCache } from '@/storage/week-cache'

const KEY = 'cybond.session'
const DEMO = 'demo'

export interface Session {
  /** `starting` until what the phone keeps has been read. */
  readonly mode: 'starting' | 'signed-out' | 'demo'
  /** Picks up where the app was closed. None of the three rejects. */
  readonly restore: () => Promise<void>
  readonly startDemo: () => Promise<void>
  readonly leave: () => Promise<void>
}

/** A phone that can't keep the choice still follows it until the app closes. */
async function quietly(write: Promise<void>): Promise<void> {
  try {
    await write
  } catch {
    // The next start asks again.
  }
}

export function createSessionStore(store: KeyValueStore): UseBoundStore<StoreApi<Session>> {
  return create<Session>()((set, get) => ({
    mode: 'starting',
    async restore() {
      const kept = await store.getItem(KEY).catch(() => null)
      if (get().mode === 'starting') set({ mode: kept === DEMO ? 'demo' : 'signed-out' })
    },
    async startDemo() {
      set({ mode: 'demo' })
      await quietly(store.setItem(KEY, DEMO))
    },
    /** What was loaded goes with the DataProvider, which only the signed-in part of the app has. */
    async leave() {
      set({ mode: 'signed-out' })
      await quietly(store.removeItem(KEY))
      await createWeekCache(store, 'demo').clear()
      await clearRuns(store, 'demo')
    },
  }))
}

export const useSession = createSessionStore(createAsyncStorageStore())
