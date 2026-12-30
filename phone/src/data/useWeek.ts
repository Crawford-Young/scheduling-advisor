import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { weekStartOf } from '@/pure/days'
import { createWeekCache } from '@/storage/week-cache'

import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { dataOf, habitsKey, LoadError, loadWeek, profileKey, weekKey } from './queries'
import type { WeekState } from './week-state'

function reasonOf(error: Error | null): 'offline' | 'failed' {
  return error instanceof LoadError && error.kind === 'offline' ? 'offline' : 'failed'
}

/** The current week and the day before it, kept on the phone as it loads. */
export function useWeek(): WeekState {
  const { mode, source, nowMs, timeZone, today, store, ready } = useData()
  const [refreshing, setRefreshing] = useState(false)
  const weekStart = weekStartOf(today)

  const week = useQuery({
    queryKey: weekKey(mode, weekStart),
    queryFn: () => loadWeek(source, weekStart, timeZone),
    enabled: ready,
  })
  const profile = useQuery({
    queryKey: profileKey(mode),
    queryFn: () => dataOf(source.getProfile()),
    enabled: ready,
  })
  const habits = useQuery({
    queryKey: habitsKey(mode),
    queryFn: () => dataOf(source.getHabits({ timeZone })),
    enabled: ready,
  })

  const loadedAtMs = week.dataUpdatedAt
  const loadedWeek = week.data
  const loadedProfile = profile.data ?? null
  const loadedHabits = habits.data ?? null

  useEffect(() => {
    if (loadedWeek === undefined) return
    void createWeekCache(store, mode, () => new Date(loadedAtMs)).save({
      week: loadedWeek,
      profile: loadedProfile,
      habits: loadedHabits,
    })
  }, [store, mode, loadedAtMs, loadedWeek, loadedProfile, loadedHabits])

  const loadAll = async (): Promise<void> => {
    await Promise.all([week.refetch(), profile.refetch(), habits.refetch()])
  }

  const reason = reasonOf(week.error)
  if (loadedWeek === undefined) {
    return week.isError
      ? { status: 'error', reason, retry: () => void loadAll() }
      : { status: 'loading' }
  }

  return {
    status: 'ready',
    events: loadedWeek.events,
    habits: loadedHabits,
    habitsError: habits.isError ? reasonOf(habits.error) : null,
    habitsLoadedAtMs: habits.dataUpdatedAt,
    today,
    nowMs,
    timeZone,
    use24h: loadedProfile?.use24h ?? phoneUses24h(),
    loadedAtMs,
    stale: week.isError ? reason : null,
    truncated: loadedWeek.truncated,
    refreshing,
    refresh: () => {
      setRefreshing(true)
      void loadAll().finally(() => setRefreshing(false))
    },
  }
}
