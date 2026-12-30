import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { weekStartOf } from '@/pure/days'
import type { ScheduleEvent } from '@/pure/types'

import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { olderHabitsOf } from './older-habits'
import { habitsQuery, reasonOf, weekQuery, type LoadedSchedule } from './queries'
import { useProfile } from './useProfile'
import { useCountedHabits, useLaidEvents } from './useWaitingCheckIns'
import type { WeekState } from './week-state'

const NO_EVENTS: readonly ScheduleEvent[] = []

/** The current week, the day before it, and what began earlier and still runs then. */
export function useWeek(): WeekState {
  const { mode, source, nowMs, timeZone, today, ready, checkIns } = useData()
  const [refreshing, setRefreshing] = useState(false)
  const weekStart = weekStartOf(today)

  const client = useQueryClient()

  const week = useQuery<LoadedSchedule>({
    ...weekQuery(client, source, mode, weekStart, timeZone),
    enabled: ready,
  })
  const profile = useProfile()
  const habits = useQuery({ ...habitsQuery(source, mode, timeZone), enabled: ready })

  const loadedAtMs = week.dataUpdatedAt
  const loadedWeek = week.data
  const countedHabits = useCountedHabits(habits.data)
  const events = useLaidEvents(loadedWeek?.events ?? NO_EVENTS)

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
    events,
    habits: countedHabits ?? null,
    olderHabits: olderHabitsOf(habits, [loadedWeek]),
    today,
    nowMs,
    timeZone,
    use24h: profile.data?.use24h ?? phoneUses24h(),
    loadedAtMs,
    stale: week.isError ? reason : isKept ? 'kept' : null,
    truncated: loadedWeek.truncated,
    incomplete: loadedWeek.incomplete,
    refreshing,
    refresh: () => {
      setRefreshing(true)
      checkIns?.flush()
      void loadAll().finally(() => setRefreshing(false))
    },
  }
}
