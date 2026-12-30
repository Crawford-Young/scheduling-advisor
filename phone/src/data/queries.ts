/** What the app asks the source for, and when it asks again. */
import NetInfo from '@react-native-community/netinfo'
import {
  focusManager,
  onlineManager,
  QueryClient,
  type FetchQueryOptions,
} from '@tanstack/react-query'
import { AppState } from 'react-native'

import { addDays } from '@/pure/days'
import type { EventDetail, Habits, Schedule } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import type { ApiFailure, ApiResult, CybondSource } from './source'

const STALE_MS = 60_000
const LAST_DAY_OF_WEEK = 6
const NOT_FOUND = 404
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
  /** There is no such thing any more, or there never was. */
  readonly isGone: boolean

  constructor(failure: ApiFailure) {
    super(`Could not load: ${failure.kind}`)
    this.kind = failure.kind
    this.isGone = failure.status === NOT_FOUND
  }
}

export async function dataOf<T>(call: Promise<ApiResult<T>>): Promise<T> {
  const answer = await call
  if (!answer.ok) throw new LoadError(answer.error)
  return answer.data
}

/** What a screen says about a failure: only a missing network has a name of its own. */
export function reasonOf(error: Error | null): 'offline' | 'failed' {
  return error instanceof LoadError && error.kind === 'offline' ? 'offline' : 'failed'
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
  // What was read from the phone or loaded stays until a screen asks, however late that is.
  // A week no screen asks for is also how the app knows that one is kept (`offline-week`).
  for (const part of ['week', 'profile', 'habits']) {
    client.setQueryDefaults([part], { gcTime: Infinity })
  }
  return client
}

/** The week as the queries hold it. */
export interface LoadedSchedule extends Schedule {
  /** When its load began, retries and all. Habits from before this are of an earlier load. */
  readonly askedAtMs: number
  /** Read from the phone, and not loaded since. */
  readonly kept?: boolean
}

/** The habits as the queries hold them. */
export interface LoadedHabits extends Habits {
  /** Read from the phone, and not loaded since. */
  readonly kept?: boolean
}

export const weekKey = (mode: CacheMode, weekStart: string): readonly string[] => [
  'week',
  mode,
  weekStart,
]
export const profileKey = (mode: CacheMode): readonly string[] => ['profile', mode]
export const habitsKey = (mode: CacheMode): readonly string[] => ['habits', mode]
export const eventKey = (mode: CacheMode, eventId: string): readonly string[] => [
  'event',
  mode,
  eventId,
]

/** One event with its plan. When it is gone, the week that may still list it is loaded again. */
export function eventQuery(
  { mode, source }: { readonly mode: CacheMode; readonly source: CybondSource },
  eventId: string,
): FetchQueryOptions<EventDetail> {
  return {
    queryKey: eventKey(mode, eventId),
    queryFn: async ({ client }) => {
      try {
        return await dataOf(source.getEvent(eventId))
      } catch (error) {
        if (error instanceof LoadError && error.isGone) {
          void client.invalidateQueries({ queryKey: ['week', mode] })
        }
        throw error
      }
    },
  }
}

export interface HabitsQuery {
  readonly queryKey: readonly string[]
  readonly queryFn: () => Promise<LoadedHabits>
}

/** One definition, because every screen that reads the habits shares the one load. */
export function habitsQuery(source: CybondSource, mode: CacheMode, timeZone: string): HabitsQuery {
  return { queryKey: habitsKey(mode), queryFn: () => dataOf(source.getHabits({ timeZone })) }
}

const beganAtMs = new WeakMap<object, number>()

/**
 * When the running load of a query began. A second try is still that load: what came in with the
 * first one is of the same load, not of an earlier one.
 */
export function loadBeganAt(client: QueryClient, queryKey: readonly unknown[]): number {
  // It is loading, so it is there.
  const query = client.getQueryCache().find({ queryKey, exact: true })!
  const known = beganAtMs.get(query)
  if (known !== undefined && query.state.fetchFailureCount > 0) return known
  const nowMs = Date.now()
  beganAtMs.set(query, nowMs)
  return nowMs
}

/**
 * The seven days, and the day before them for what runs past midnight into the first. When only
 * that day fails, the one already held in `previous` stays.
 */
export async function loadWeek(
  source: CybondSource,
  weekStart: string,
  timeZone: string,
  previous?: Schedule,
): Promise<Schedule> {
  const dayBefore = addDays(weekStart, -1)
  // Two calls, because one answers seven days at most.
  const [week, before] = await Promise.all([
    dataOf(
      source.getSchedule({ from: weekStart, to: addDays(weekStart, LAST_DAY_OF_WEEK), timeZone }),
    ),
    source.getSchedule({ from: dayBefore, to: dayBefore, timeZone }),
  ])
  let earlier: Pick<Schedule, 'events' | 'truncated'>
  if (before.ok) earlier = before.data
  else if (previous?.from === dayBefore && previous.timeZone === timeZone) {
    const events = previous.events.filter((event) => event.localDate === dayBefore)
    earlier = { events, truncated: previous.truncated }
  } else return week
  return {
    ...week,
    from: dayBefore,
    events: [...earlier.events, ...week.events],
    truncated: earlier.truncated || week.truncated,
  }
}
