/** What the app asks the source for, and when it asks again. */
import NetInfo from '@react-native-community/netinfo'
import { focusManager, onlineManager, QueryClient } from '@tanstack/react-query'
import { AppState } from 'react-native'

import { addDays, localDateOf } from '@/pure/days'
import type { Habits, Profile, Schedule, ScheduleEvent } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import type { ApiFailure, ApiResult, CybondSource } from './source'

const STALE_MS = 60_000
const DAYS_PER_WEEK = 7
const LAST_DAY_OF_WEEK = 6
/** Failures that may be gone a second later. */
const PASSING: readonly ApiFailure['kind'][] = ['offline', 'server']

// The phone's own signals for "back in the app" and "back online".
focusManager.setEventListener((setFocused) => {
  const app = AppState.addEventListener('change', (state) => setFocused(state === 'active'))
  return () => app.remove()
})
onlineManager.setEventListener((setOnline) =>
  // Null means the phone doesn't know yet, which is not the same as no network.
  NetInfo.addEventListener(({ isConnected }) => setOnline(isConnected !== false)),
)

/** A source's failure, thrown because a query knows no other way to fail. */
export class LoadError extends Error {
  readonly kind: ApiFailure['kind']

  constructor(failure: ApiFailure) {
    super(`Could not load: ${failure.kind}`)
    this.kind = failure.kind
  }
}

export async function dataOf<T>(call: Promise<ApiResult<T>>): Promise<T> {
  const answer = await call
  if (!answer.ok) throw new LoadError(answer.error)
  return answer.data
}

export function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE_MS,
        // The source says itself when there is no network, and the demo needs none.
        networkMode: 'always',
        refetchOnReconnect: 'always',
        retry: (failures, error) =>
          failures === 0 && error instanceof LoadError && PASSING.includes(error.kind),
      },
    },
  })
  return client
}

/** The week as the queries hold it. */
export interface LoadedSchedule extends Schedule {
  /** When it was asked for. Habit counts from before this are not of the same load. */
  readonly askedAtMs: number
  /** Read from the phone, and not loaded since. */
  readonly kept?: boolean
}

export const weekKey = (mode: CacheMode, weekStart: string): readonly string[] => [
  'week',
  mode,
  weekStart,
]
export const eventKey = (mode: CacheMode, eventId: string): readonly string[] => [
  'event',
  mode,
  eventId,
]
export const profileKey = (mode: CacheMode): readonly string[] => ['profile', mode]
export const habitsKey = (mode: CacheMode): readonly string[] => ['habits', mode]

/** Whether an event from before the week starts on the day before it, or is still running then. */
function reaches(event: ScheduleEvent, dayBefore: string, timeZone: string): boolean {
  if (event.localDate === dayBefore) return true
  // An end at midnight belongs to the day that ends there, all day or not.
  return event.endAt !== null && localDateOf(Date.parse(event.endAt) - 1, timeZone) >= dayBefore
}

/**
 * The seven days, and what reaches into them from before: what starts on the day before (`from`),
 * and what started earlier and still runs then. When only the call for the earlier days fails,
 * those already held in `previous` stay.
 */
export async function loadWeek(
  source: CybondSource,
  weekStart: string,
  timeZone: string,
  previous?: Schedule,
): Promise<Schedule> {
  const dayBefore = addDays(weekStart, -1)
  // Two calls, because one answers seven days at most.
  // The API picks by start date, so what started over seven days before the week is not found.
  const [week, before] = await Promise.all([
    dataOf(
      source.getSchedule({ from: weekStart, to: addDays(weekStart, LAST_DAY_OF_WEEK), timeZone }),
    ),
    source.getSchedule({ from: addDays(weekStart, -DAYS_PER_WEEK), to: dayBefore, timeZone }),
  ])
  let earlier: Pick<Schedule, 'events' | 'truncated'>
  if (before.ok) {
    const events = before.data.events.filter((event) => reaches(event, dayBefore, timeZone))
    earlier = { events, truncated: before.data.truncated }
  } else if (previous?.from === dayBefore && previous.timeZone === timeZone) {
    const events = previous.events.filter((event) => event.localDate < weekStart)
    earlier = { events, truncated: previous.truncated }
  } else return week
  return {
    ...week,
    from: dayBefore,
    events: [...earlier.events, ...week.events],
    truncated: earlier.truncated || week.truncated,
  }
}

export interface Query<T> {
  readonly queryKey: readonly string[]
  readonly queryFn: () => Promise<T>
}

// One definition each, for every hook that reads them: the cache holds whichever answered last.

export function weekQuery(
  client: QueryClient,
  source: CybondSource,
  mode: CacheMode,
  weekStart: string,
  timeZone: string,
): Query<LoadedSchedule> {
  const queryKey = weekKey(mode, weekStart)
  return {
    queryKey,
    queryFn: async () => {
      const askedAtMs = Date.now()
      const previous = client.getQueryData<LoadedSchedule>(queryKey)
      // Not spread over `previous`: what comes back is loaded, so it is not `kept`.
      return { ...(await loadWeek(source, weekStart, timeZone, previous)), askedAtMs }
    },
  }
}

export function profileQuery(source: CybondSource, mode: CacheMode): Query<Profile> {
  return { queryKey: profileKey(mode), queryFn: () => dataOf(source.getProfile()) }
}

export function habitsQuery(
  source: CybondSource,
  mode: CacheMode,
  timeZone: string,
): Query<Habits> {
  return { queryKey: habitsKey(mode), queryFn: () => dataOf(source.getHabits({ timeZone })) }
}
