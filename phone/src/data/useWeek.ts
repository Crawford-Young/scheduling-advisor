import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { weekStartOf } from '@/pure/days'
import { createWeekCache } from '@/storage/week-cache'

import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import {
  dataOf,
  habitsKey,
  LoadError,
  loadWeek,
  profileKey,
  weekKey,
  type LoadedSchedule,
} from './queries'
import type { WeekState } from './week-state'

function reasonOf(error: Error | null): 'offline' | 'failed' {
  return error instanceof LoadError && error.kind === 'offline' ? 'offline' : 'failed'
}

/** The current week and the day before it, kept on the phone as it loads. */
export function useWeek(): WeekState {
  const { mode, source, nowMs, timeZone, today, store, ready } = useData()
  const [refreshing, setRefreshing] = useState(false)
  const weekStart = weekStartOf(today)

  const client = useQueryClient()

  const week = useQuery({
    queryKey: weekKey(mode, weekStart),
    queryFn: async ({ queryKey }): Promise<LoadedSchedule> => {
      const askedAtMs = Date.now()
      const previous = client.getQueryData<LoadedSchedule>(queryKey)
      // Not spread over `previous`: what comes back is loaded, so it is not `kept`.
      return { ...(await loadWeek(source, weekStart, timeZone, previous)), askedAtMs }
    },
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
  // Counts from before the shown week was asked for are of an earlier load.
  const isOlder = habits.dataUpdatedAt < (loadedWeek?.askedAtMs ?? 0)
  const isOfThisWeek = habits.data !== undefined && habits.data.weekStart >= weekStart
  const loadedHabits = isOfThisWeek && !(isOlder && habits.isError) ? habits.data : null
  // Kept under the week's time, so older counts on their way to being replaced are left out.
  const keptHabits = isOlder && habits.isFetching ? null : loadedHabits

  useEffect(() => {
    if (loadedWeek === undefined) return
    const { askedAtMs: _askedAtMs, kept: _kept, ...schedule } = loadedWeek
    void createWeekCache(store, mode, () => new Date(loadedAtMs)).save({
      week: schedule,
      profile: loadedProfile,
      habits: keptHabits,
    })
  }, [store, mode, loadedAtMs, loadedWeek, loadedProfile, keptHabits])

  const loadAll = async (): Promise<void> => {
    await Promise.all([week.refetch(), profile.refetch(), habits.refetch()])
  }

  const reason = reasonOf(week.error)
  if (loadedWeek === undefined) {
    if (!week.isError) return { status: 'loading' }
    const hasOtherWeek = client
      .getQueriesData({ queryKey: ['week', mode] })
      .some(([, data]) => data !== undefined)
    return {
      status: 'error',
      reason: reason === 'offline' && hasOtherWeek ? 'offline-week' : reason,
      retry: () => void loadAll(),
    }
  }
  const isKept = loadedWeek.kept === true && week.isFetching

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
    stale: week.isError ? reason : isKept ? 'kept' : null,
    truncated: loadedWeek.truncated,
    refreshing,
    refresh: () => {
      setRefreshing(true)
      void loadAll().finally(() => setRefreshing(false))
    },
  }
}
