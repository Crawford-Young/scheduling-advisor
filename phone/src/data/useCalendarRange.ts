import { useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'

import { addDays, weekStartOf } from '@/pure/days'
import type { Habits, Schedule, ScheduleEvent } from '@/pure/types'

import type { CalendarRange } from './calendar-range'
import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { dataOf, habitsKey, LoadError, loadWeek, profileKey, weekKey } from './queries'

const DAYS_PER_WEEK = 7
const NO_EVENTS: readonly ScheduleEvent[] = []

export interface CalendarData {
  readonly range: CalendarRange
  readonly habits: Habits | null
  readonly use24h: boolean
}

type Week = UseQueryResult<Schedule>

/** Each event once, as the week loaded last has it: two weeks both bring the day between them. */
function joined(weeks: readonly Week[]): readonly ScheduleEvent[] {
  const byId = new Map<string, ScheduleEvent>()
  for (const week of [...weeks].sort((a, b) => a.dataUpdatedAt - b.dataUpdatedAt)) {
    for (const event of week.data?.events ?? []) byId.set(event.id, event)
  }
  return [...byId.values()]
}

function reasonOf(weeks: readonly Week[]): 'offline' | 'failed' | null {
  const errors = weeks.flatMap((week) => (week.isError ? [week.error] : []))
  if (errors.length === 0) return null
  const offline = errors.some((error) => error instanceof LoadError && error.kind === 'offline')
  return offline ? 'offline' : 'failed'
}

/**
 * The events of any dates, in order, from the weeks they fall in. The weeks are those Today reads,
 * and the ones on both sides are loaded ahead.
 */
export function useCalendarRange(dates: readonly string[]): CalendarData {
  const { mode, source, timeZone, ready } = useData()
  const client = useQueryClient()
  // Whose events these are, asked for as `useWeek` asks, so each is loaded once.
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
  const [refreshing, setRefreshing] = useState(false)

  const first = weekStartOf(dates[0]!)
  const last = weekStartOf(dates[dates.length - 1]!)
  const query = (weekStart: string) => ({
    queryKey: weekKey(mode, weekStart),
    queryFn: () => loadWeek(source, weekStart, timeZone),
  })
  // A view shows seven days at most, so it falls in one week or in two.
  const weeks = useQueries({
    queries: (first === last ? [first] : [first, last]).map((weekStart) => ({
      ...query(weekStart),
      enabled: ready,
    })),
  })

  const [start, end] = weeks as [Week, Week | undefined]
  // A week that failed before stays failed while it is tried again, so the rest stays up.
  const settled = end === undefined || end.data !== undefined || end.errorUpdateCount > 0
  const status = start.data !== undefined && settled ? 'ready' : start.isError ? 'error' : 'loading'

  const events = useMemo(
    () => (status === 'ready' ? joined(end === undefined ? [start] : [start, end]) : NO_EVENTS),
    // The results are new objects on every render; what they hold is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, start.data, start.dataUpdatedAt, end?.data, end?.dataUpdatedAt],
  )

  const isThere = status === 'ready'
  const before = addDays(first, -DAYS_PER_WEEK)
  const after = addDays(last, DAYS_PER_WEEK)
  useEffect(() => {
    if (!isThere) return
    for (const weekStart of [before, after]) {
      void client.prefetchQuery({
        queryKey: weekKey(mode, weekStart),
        queryFn: () => loadWeek(source, weekStart, timeZone),
      })
    }
  }, [isThere, before, after, client, mode, source, timeZone])

  const loaded = weeks.filter((week) => week.data !== undefined)
  const loadAll = async (): Promise<void> => {
    await Promise.all([...weeks.map((week) => week.refetch()), profile.refetch(), habits.refetch()])
  }

  return {
    range: {
      status,
      events,
      stale: reasonOf(weeks),
      loadedAtMs:
        loaded.length === 0 ? null : Math.min(...loaded.map((week) => week.dataUpdatedAt)),
      truncated: loaded.some((week) => week.data.truncated),
      partial: isThere && loaded.length < weeks.length,
      retry: () => void loadAll(),
      refreshing,
      refresh: () => {
        setRefreshing(true)
        void loadAll().finally(() => setRefreshing(false))
      },
    },
    habits: habits.data ?? null,
    use24h: profile.data?.use24h ?? phoneUses24h(),
  }
}
