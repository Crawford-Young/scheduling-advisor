import type { QueryClient } from '@tanstack/react-query'

import { todayIn, weekStartOf } from '@/pure/days'
import type { CacheMode, WeekCache } from '@/storage/week-cache'

import { readClock } from './clock'
import { habitsKey, profileKey, weekKey } from './queries'

/**
 * The one place that writes to the phone's copy. Whatever a load brings is kept as it comes in,
 * under its own time, whichever screen asked. Of the weeks, only the current one. Returns how to
 * stop.
 */
export function keepLoaded(client: QueryClient, cache: WeekCache, mode: CacheMode): () => void {
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    const { nowMs, timeZone } = readClock()
    const keys = {
      week: weekKey(mode, weekStartOf(todayIn(nowMs, timeZone))),
      profile: profileKey(mode),
      habits: habitsKey(mode),
    }
    const { state } = event.query
    const queryKey = event.query.queryKey as readonly unknown[]
    for (const part of ['week', 'profile', 'habits'] as const) {
      if (keys[part].join() === queryKey.join()) {
        void cache.save(part, state.data, state.dataUpdatedAt)
      }
    }
  })
}
