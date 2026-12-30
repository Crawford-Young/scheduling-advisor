import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'

import { weekStartOf } from '@/pure/days'

import { withCheckIn } from './check-in-changes'
import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import {
  habitsQuery,
  loadBeganAt,
  loadWeek,
  reasonOf,
  weekKey,
  type LoadedSchedule,
} from './queries'
import { useProfile } from './useProfile'
import { useCountedHabits, useLaidCheckIns } from './useWaitingCheckIns'
import type { WeekState } from './week-state'

/** The current week and the day before it. */
export function useWeek(): WeekState {
  const { mode, source, nowMs, timeZone, today, ready, checkIns } = useData()
  const [refreshing, setRefreshing] = useState(false)
  const weekStart = weekStartOf(today)

  const client = useQueryClient()

  const week = useQuery({
    queryKey: weekKey(mode, weekStart),
    queryFn: async ({ queryKey }): Promise<LoadedSchedule> => {
      const askedAtMs = loadBeganAt(client, queryKey)
      const previous = client.getQueryData<LoadedSchedule>(queryKey)
      // Not spread over `previous`: what comes back is loaded, so it is not `kept`.
      return { ...(await loadWeek(source, weekStart, timeZone, previous)), askedAtMs }
    },
    enabled: ready,
  })
  const profile = useProfile()
  const habits = useQuery({ ...habitsQuery(source, mode, timeZone), enabled: ready })

  const loadedAtMs = week.dataUpdatedAt
  const loadedWeek = week.data
  const countedHabits = useCountedHabits(habits.data)
  const laid = useLaidCheckIns()
  const events = useMemo(() => {
    const byEvent = new Map(laid.map(({ eventId, checkIn }) => [eventId, checkIn]))
    return loadedWeek?.events.map((event) => {
      const checkIn = byEvent.get(event.id)
      return checkIn === undefined ? event : withCheckIn(event, checkIn)
    })
  }, [laid, loadedWeek])
  // From before the shown week was asked for, so of an earlier load.
  const isOlder = habits.dataUpdatedAt < (loadedWeek?.askedAtMs ?? 0)

  const loadAll = async (): Promise<void> => {
    await Promise.all([week.refetch(), profile.refetch(), habits.refetch()])
  }

  const reason = reasonOf(week.error)
  if (loadedWeek === undefined || events === undefined) {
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
    // Loaded ones with newer on their way get no line: it would be gone again at once.
    olderHabits:
      habits.data !== undefined && isOlder && (habits.isError || habits.data.kept === true)
        ? {
            loadedAtMs: habits.dataUpdatedAt,
            failed: habits.isError && reasonOf(habits.error) === 'failed',
          }
        : null,
    today,
    nowMs,
    timeZone,
    use24h: profile.data?.use24h ?? phoneUses24h(),
    loadedAtMs,
    stale: week.isError ? reason : isKept ? 'kept' : null,
    truncated: loadedWeek.truncated,
    refreshing,
    refresh: () => {
      setRefreshing(true)
      checkIns?.flush()
      void loadAll().finally(() => setRefreshing(false))
    },
  }
}
