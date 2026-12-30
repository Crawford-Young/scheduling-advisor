import type { ReactElement } from 'react'
import { useData } from '@/data/DataProvider'
import { useSession } from '@/data/session-store'
import { useWeek } from '@/data/useWeek'
import type { WeekState } from '@/data/week-state'
import { HabitsScreen } from './HabitsScreen'
import type { HabitsProps } from './types'

type FailedWeek = Extract<WeekState, { readonly status: 'error' }>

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
  loadedAtMs: 0,
  retry: wait,
  refreshing: false,
  refresh: wait,
  use24h: false,
}

/** The week did not load, which leaves the habits kept from before, if any. */
function failedFrom({ reason, retry, keptHabits }: FailedWeek): Loaded {
  const again = { ...NOTHING, retry, refresh: retry }
  if (keptHabits === undefined) {
    return { ...again, status: 'error', stale: reason === 'failed' ? 'failed' : 'offline' }
  }
  const { habits, habitsError, habitsLoadedAtMs, use24h } = keptHabits
  return {
    ...again,
    status: 'ready',
    habits,
    stale: habitsError,
    loadedAtMs: habitsLoadedAtMs,
    use24h,
  }
}

/** The habits come with the week, but can be missing from it or older than it. */
function loadedFrom(week: WeekState): Loaded {
  switch (week.status) {
    case 'loading':
      return NOTHING
    case 'error':
      return failedFrom(week)
    case 'ready': {
      const { habits, habitsError, habitsLoadedAtMs, refreshing, refresh, use24h } = week
      const missing = habitsError === null ? 'loading' : 'error'
      return {
        status: habits === null ? missing : 'ready',
        habits,
        stale: habitsError,
        loadedAtMs: habitsLoadedAtMs,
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
  const { today, nowMs, timeZone } = useData()
  return (
    <HabitsScreen
      {...loadedFrom(useWeek())}
      today={today}
      nowMs={nowMs}
      timeZone={timeZone}
      demo={demo}
    />
  )
}
