import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import type { Habits } from '@/pure/types'

import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { habitsQuery, reasonOf } from './queries'
import { useProfile } from './useProfile'
import { useCountedHabits } from './useWaitingCheckIns'

export interface HabitsState {
  /** `loading` and `error` only while there are no habits at all: old ones are `ready`. */
  readonly status: 'loading' | 'error' | 'ready'
  readonly habits: Habits | null
  /** When `habits` were loaded; read only with them. */
  readonly loadedAtMs: number
  /** Why the last load failed; `kept` while the first load over the phone's copy runs. */
  readonly stale: 'offline' | 'failed' | 'kept' | null
  /** A load asked for with `refresh` is running. */
  readonly refreshing: boolean
  /** Always loads, however fresh the habits are. */
  readonly refresh: () => void
  readonly use24h: boolean
}

/** The habits on their own. The week loads apart from them and never decides what is shown here. */
export function useHabits(): HabitsState {
  const { mode, source, timeZone, ready, checkIns } = useData()
  const [refreshing, setRefreshing] = useState(false)
  const profile = useProfile()
  const query = useQuery({ ...habitsQuery(source, mode, timeZone), enabled: ready })

  const habits = useCountedHabits(query.data) ?? null
  const isKept = query.data?.kept === true && query.isFetching
  const missing = query.isError ? 'error' : 'loading'

  return {
    status: habits === null ? missing : 'ready',
    habits,
    loadedAtMs: query.dataUpdatedAt,
    stale: query.isError ? reasonOf(query.error) : isKept ? 'kept' : null,
    refreshing,
    refresh: () => {
      setRefreshing(true)
      checkIns?.flush()
      void Promise.all([query.refetch(), profile.refetch()]).finally(() => setRefreshing(false))
    },
    use24h: profile.data?.use24h ?? phoneUses24h(),
  }
}
