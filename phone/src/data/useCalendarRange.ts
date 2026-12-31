import { useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'

import { addDays, weekStartOf } from '@/pure/days'
import type { Habits, ScheduleEvent } from '@/pure/types'

import type { CalendarRange } from './calendar-range'
import { phoneUses24h } from './clock'
import { useData } from './DataProvider'
import { olderHabitsOf } from './older-habits'
import { habitsQuery, reasonOf, weekQuery, wouldBring, type LoadedSchedule } from './queries'
import { useProfile } from './useProfile'
import { useCountedHabits, useLaidEvents } from './useWaitingCheckIns'
import type { OlderHabits } from './week-state'

const DAYS_PER_WEEK = 7

export interface CalendarData {
  readonly range: CalendarRange
  readonly habits: Habits | null
  readonly olderHabits: OlderHabits | null
  readonly use24h: boolean
  /** Every week on show was asked for at this time or later; null when some of it may be older. */
  readonly freshSinceMs: number | null
}

type Week = UseQueryResult<LoadedSchedule>
type HeldWeek = Pick<Week, 'data' | 'dataUpdatedAt'>

/** Whether another week has, from a later load, the day of a copy held from before this week. */
function isOutdated(event: ScheduleEvent, week: LoadedSchedule, all: readonly HeldWeek[]): boolean {
  const { localDate } = event
  if (!week.incomplete || localDate >= weekStartOf(week.to)) return false
  return all.some(({ data, dataUpdatedAt }) => {
    if (data === undefined || data === week || dataUpdatedAt <= (week.earlierAtMs ?? 0))
      return false
    const from = data.incomplete ? weekStartOf(data.to) : data.from
    if (localDate < from || localDate > data.to) return false
    // A list cut short says nothing about what it lacks.
    return !data.truncated || data.events.some(({ id }) => id === event.id)
  })
}

/**
 * Each event once, as the week loaded last has it: two weeks both bring what runs over the edge
 * between them. What that load should have brought and did not is no longer there.
 */
export function joined(weeks: readonly HeldWeek[]): readonly ScheduleEvent[] {
  const byId = new Map<string, ScheduleEvent>()
  for (const { data } of [...weeks].sort((a, b) => a.dataUpdatedAt - b.dataUpdatedAt)) {
    if (data === undefined) continue
    for (const event of byId.values()) if (wouldBring(data, event)) byId.delete(event.id)
    for (const event of data.events) {
      if (!isOutdated(event, data, weeks)) byId.set(event.id, event)
    }
  }
  return [...byId.values()]
}

function staleOf(weeks: readonly Week[]): CalendarRange['stale'] {
  const errors = weeks.flatMap((week) => (week.isError ? [week.error] : []))
  if (errors.length === 0) {
    // The first load over the phone's copy is still running.
    return weeks.some((week) => week.data?.kept === true && week.isFetching) ? 'kept' : null
  }
  return errors.some((error) => reasonOf(error) === 'offline') ? 'offline' : 'failed'
}

/**
 * The events of any dates, from the weeks they fall in. The weeks are those Today reads,
 * and the ones on both sides are loaded ahead.
 */
export function useCalendarRange(dates: readonly string[]): CalendarData {
  const { mode, source, timeZone, ready, checkIns } = useData()
  const client = useQueryClient()
  // Whose events these are, asked for as `useWeek` asks, so each is loaded once.
  const profile = useProfile()
  const habits = useQuery({ ...habitsQuery(source, mode, timeZone), enabled: ready })
  const [refreshing, setRefreshing] = useState(false)

  const first = weekStartOf(dates[0]!)
  const last = weekStartOf(dates[dates.length - 1]!)
  // A view shows seven days at most, so it falls in one week or in two.
  const weeks = useQueries({
    queries: (first === last ? [first] : [first, last]).map((weekStart) => ({
      ...weekQuery(client, source, mode, weekStart, timeZone),
      enabled: ready,
    })),
  })

  const [start, end] = weeks as [Week, Week | undefined]
  const before = addDays(first, -DAYS_PER_WEEK)
  // Never loaded from here: it only says what has gone from the days before the first week.
  const [earlier] = useQueries({
    queries: [{ ...weekQuery(client, source, mode, before, timeZone), enabled: false }],
  })
  const loaded = weeks.flatMap(({ data }) => (data === undefined ? [] : [data]))
  const missing = weeks.filter((week) => week.data === undefined)
  const isThere = loaded.length > 0
  const partial = missing.some((week) => week.isError) ? 'failed' : 'loading'
  const failed = missing.every((week) => week.isError)

  const loadedEvents = useMemo(
    () => {
      const shown = end === undefined ? [start] : [start, end]
      const ids = new Set(shown.flatMap(({ data }) => data?.events.map(({ id }) => id) ?? []))
      return joined([earlier, ...shown]).filter(({ id }) => ids.has(id))
    },
    // The results are new objects on every render; what they hold is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [start.data, start.dataUpdatedAt, end?.data, end?.dataUpdatedAt, earlier.data],
  )

  const events = useLaidEvents(loadedEvents)
  const countedHabits = useCountedHabits(habits.data)

  const after = addDays(last, DAYS_PER_WEEK)
  useEffect(() => {
    if (!isThere) return
    for (const weekStart of [before, after]) {
      void client.prefetchQuery(weekQuery(client, source, mode, weekStart, timeZone))
    }
  }, [isThere, before, after, client, mode, source, timeZone])

  const loadAll = async (): Promise<void> => {
    await Promise.all([...weeks.map((week) => week.refetch()), profile.refetch(), habits.refetch()])
  }

  return {
    range: {
      status: isThere ? 'ready' : failed ? 'error' : 'loading',
      events,
      stale: staleOf(weeks),
      loadedAtMs: isThere
        ? Math.min(...weeks.flatMap((week) => (week.data ? [week.dataUpdatedAt] : [])))
        : null,
      truncated: loaded.some((week) => week.truncated),
      // The first week, when it is all there, has the days the second one missed.
      incomplete: (start.data ?? end?.data)?.incomplete === true,
      partial: isThere && missing.length > 0 ? partial : null,
      retry: () => void loadAll(),
      refreshing,
      refresh: () => {
        setRefreshing(true)
        checkIns?.flush()
        void loadAll().finally(() => setRefreshing(false))
      },
    },
    habits: countedHabits ?? null,
    olderHabits: olderHabitsOf(habits, loaded),
    use24h: profile.data?.use24h ?? phoneUses24h(),
    freshSinceMs: weeks.every(({ data }) => data !== undefined && !data.incomplete)
      ? Math.min(...loaded.map((week) => week.askedAtMs))
      : null,
  }
}
