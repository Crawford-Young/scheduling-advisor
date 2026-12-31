import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useEffect, useMemo, type ReactElement } from 'react'
import { AppState } from 'react-native'

import { phoneUses24h } from '@/data/clock'
import { useData } from '@/data/DataProvider'
import { weekQuery, type LoadedSchedule } from '@/data/queries'
import { joined } from '@/data/useCalendarRange'
import { useProfile } from '@/data/useProfile'
import { useLaidEvents } from '@/data/useWaitingCheckIns'
import { addDays, weekStartOf } from '@/pure/days'

import type { ReminderKeeper } from './reminder-keeper'
import { useReminderKeeper, useReminderState } from './useReminders'

const DAYS_PER_WEEK = 7

type Week = UseQueryResult<LoadedSchedule>

/** Tells the reminders what is loaded of this week and the next, and loads both. */
function FollowWeeks({ keeper }: { readonly keeper: ReminderKeeper }): null {
  const { mode, source, timeZone, today, ready } = useData()
  const client = useQueryClient()
  const profile = useProfile()
  const use24h = profile.data?.use24h ?? phoneUses24h()

  const thisWeek = weekStartOf(today)
  const both = useQueries({
    queries: [thisWeek, addDays(thisWeek, DAYS_PER_WEEK)].map((weekStart) => ({
      ...weekQuery(client, source, mode, weekStart, timeZone),
      enabled: ready,
    })),
  })
  const [first, second] = both as [Week, Week]

  const { weeks, loadedEvents } = useMemo(
    () => ({
      weeks: [first, second].flatMap(({ data }) => (data === undefined ? [] : [data])),
      loadedEvents: joined([first, second]),
    }),
    // The results are new objects on every render; what they hold is not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [first.data, first.dataUpdatedAt, second.data, second.dataUpdatedAt],
  )
  const events = useLaidEvents(loadedEvents)

  useEffect(() => {
    keeper.follow({ weeks, events, timeZone, use24h })
  }, [keeper, weeks, events, timeZone, use24h])

  return null
}

/** Keeps the reminders on this phone as the calendar has them. Once in each `DataProvider`. */
export function ReminderSync(): ReactElement | null {
  const keeper = useReminderKeeper()
  const { on, allowed } = useReminderState(keeper)

  useEffect(() => {
    if (keeper === null) return undefined
    void keeper.start()
    // The person may come from the phone's settings.
    const listening = AppState.addEventListener('change', (state) => {
      if (state === 'active') void keeper.look()
    })
    return () => listening.remove()
  }, [keeper])

  return keeper !== null && on && allowed === 'yes' ? <FollowWeeks keeper={keeper} /> : null
}
