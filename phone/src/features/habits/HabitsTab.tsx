import type { ReactElement } from 'react'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useWeek } from '@/data/useWeek'
import type { WeekState } from '@/data/week-state'
import { HabitsScreen } from './HabitsScreen'
import type { HabitsProps } from './types'

type Loaded = Pick<
  HabitsProps,
  'status' | 'habits' | 'stale' | 'loadedAtMs' | 'retry' | 'refreshing' | 'refresh' | 'use24h'
>

/** A pull while the first load runs: it is already on its way. */
const wait = (): void => undefined

const NOTHING: Loaded = {
  status: 'loading',
  habits: null,
  stale: null,
  loadedAtMs: null,
  retry: wait,
  refreshing: false,
  refresh: wait,
  use24h: false,
}

/** The habits come with the week, but can be missing from it or older than it. */
function loadedFrom(week: WeekState): Loaded {
  switch (week.status) {
    case 'loading':
      return NOTHING
    case 'error':
      return {
        ...NOTHING,
        status: 'error',
        stale: week.reason === 'failed' ? 'failed' : 'offline',
        retry: week.retry,
      }
    case 'ready': {
      const { habits, habitsError, habitsLoadedAtMs, refreshing, refresh, use24h } = week
      const missing = habitsError === null ? 'loading' : 'error'
      return {
        status: habits === null ? missing : 'ready',
        habits,
        stale: habitsError,
        loadedAtMs: habits === null ? null : habitsLoadedAtMs,
        retry: refresh,
        refreshing,
        refresh,
        use24h,
      }
    }
  }
}

export function HabitsTab(): ReactElement {
  const demo = useSession((session) => session.mode === 'demo')
  const { today, timeZone } = useData()
  return <HabitsScreen {...loadedFrom(useWeek())} today={today} timeZone={timeZone} demo={demo} />
}
