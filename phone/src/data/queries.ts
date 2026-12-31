/** What the app asks the source for, and when it asks again. */
import NetInfo from '@react-native-community/netinfo'
import {
  focusManager,
  onlineManager,
  QueryClient,
  type FetchQueryOptions,
  type Query as HeldQuery,
} from '@tanstack/react-query'
import { AppState } from 'react-native'

import type { Chat, ChatListItem } from '@/pure/chat-types'
import { addDays, localDateOf, weekStartOf } from '@/pure/days'
import type { EventDetail, Habits, Schedule, ScheduleEvent } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import type { ApiFailure, ApiResult, CybondSource } from './source'

const STALE_MS = 60_000
const DAYS_PER_WEEK = 7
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

/**
 * Puts a change into what is loaded. It is no newer load of it: it keeps the time of the last one,
 * and a failed refresh since then still says so.
 */
export function patchLoaded(client: QueryClient, query: HeldQuery, data: unknown): void {
  const { queryKey, state } = query
  const { dataUpdatedAt, error, errorUpdatedAt, status } = state
  client.setQueryData(queryKey, data, { updatedAt: dataUpdatedAt })
  if (error !== null) {
    client
      .getQueryCache()
      .find({ queryKey, exact: true })
      ?.setState({ error, errorUpdatedAt, status })
  }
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
  // The chats with Cy are in memory only, so they stay there for the whole sign-in.
  const kept = [
    'week',
    'profile',
    'habits',
    'friends',
    'friend-week',
    'friend-sends',
    'chats',
    'chat',
  ]
  for (const part of kept) {
    client.setQueryDefaults([part], { gcTime: Infinity })
  }
  return client
}

/** The week as the queries hold it. */
export interface LoadedSchedule extends Schedule {
  /** When its load began, retries and all. Habits from before this are of an earlier load. */
  readonly askedAtMs: number
  /** The last call for the days before the week failed, so some events may be missing. */
  readonly incomplete: boolean
  /** When incomplete: when the days before the week, held from an earlier load, were loaded. */
  readonly earlierAtMs?: number | undefined
  /** Whether the days before the week were cut short, whatever the week itself was. */
  readonly earlierTruncated?: boolean | undefined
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

export interface Query<T> {
  readonly queryKey: readonly string[]
  readonly queryFn: () => Promise<T>
}

// One definition each, for every hook that reads them, because they share the one load.

export function habitsQuery(
  source: CybondSource,
  mode: CacheMode,
  timeZone: string,
): Query<LoadedHabits> {
  return { queryKey: habitsKey(mode), queryFn: () => dataOf(source.getHabits({ timeZone })) }
}

// The chats with Cy.
export const chatsKey = (mode: CacheMode): readonly string[] => ['chats', mode]
export const chatKey = (mode: CacheMode, chatId: string): readonly string[] => [
  'chat',
  mode,
  chatId,
]
/** The last used first. */
export function chatsQuery(source: CybondSource, mode: CacheMode): Query<readonly ChatListItem[]> {
  return {
    queryKey: chatsKey(mode),
    queryFn: async () => (await dataOf(source.cy.getChats())).chats,
  }
}
export function chatQuery(source: CybondSource, mode: CacheMode, chatId: string): Query<Chat> {
  return { queryKey: chatKey(mode, chatId), queryFn: () => dataOf(source.cy.getChat(chatId)) }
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

/** Whether an event from before the week starts on the day before it, or is still running then. */
function reaches(event: ScheduleEvent, dayBefore: string, timeZone: string): boolean {
  if (event.localDate === dayBefore) return true
  // An end at midnight belongs to the day that ends there, all day or not.
  return event.endAt !== null && localDateOf(Date.parse(event.endAt) - 1, timeZone) >= dayBefore
}

/**
 * The seven days, and what reaches into them from before: what starts on the day before (`from`),
 * and what started earlier and still runs then. When only the call for the earlier days fails,
 * those already held in `previous` stay, and the week is `incomplete`.
 */
export async function loadWeek(
  source: CybondSource,
  weekStart: string,
  timeZone: string,
  previous?: Schedule & Pick<LoadedSchedule, 'earlierTruncated'>,
): Promise<Schedule & Pick<LoadedSchedule, 'incomplete' | 'earlierTruncated'>> {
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
    // A copy from before the two were told apart only knows it of both together.
    earlier = { events, truncated: previous.earlierTruncated ?? previous.truncated }
  } else return { ...week, incomplete: true }
  // An event moved into the week between the two answers is in both.
  const inWeek = new Set(week.events.map(({ id }) => id))
  return {
    ...week,
    from: dayBefore,
    events: [...earlier.events.filter(({ id }) => !inWeek.has(id)), ...week.events],
    truncated: earlier.truncated || week.truncated,
    earlierTruncated: earlier.truncated,
    incomplete: !before.ok,
  }
}

/** Whether a load of this week would have brought the event, if it were still there. */
export function wouldBring(week: LoadedSchedule, event: ScheduleEvent): boolean {
  const weekStart = weekStartOf(week.to)
  const { localDate } = event
  if (week.truncated || localDate > week.to) return false
  if (localDate >= weekStart) return true
  return (
    !week.incomplete &&
    localDate >= addDays(weekStart, -DAYS_PER_WEEK) &&
    reaches(event, addDays(weekStart, -1), week.timeZone)
  )
}

/** A week as a query holds it, loaded or not. */
export interface HeldWeek {
  readonly data: LoadedSchedule | undefined
  readonly dataUpdatedAt: number
}

/**
 * Whether one week, or two in a row, may lack events of the days before. The first week has the
 * days the second one missed, but only when it is whole, and as new as the second one.
 */
export function mayMissEarlier([first, second]: readonly [HeldWeek, HeldWeek?]): boolean {
  if (first.data?.incomplete) return true
  if (!second?.data?.incomplete) return false
  return (
    first.data === undefined ||
    first.data.truncated ||
    second.data.askedAtMs - first.dataUpdatedAt >= STALE_MS
  )
}

interface WeekQuery extends Query<LoadedSchedule> {
  readonly staleTime: (query: Held) => number
  readonly refetchInterval: (query: Held) => number | false
}

interface Held {
  readonly state: { readonly data: LoadedSchedule | undefined }
}

export function weekQuery(
  client: QueryClient,
  source: CybondSource,
  mode: CacheMode,
  weekStart: string,
  timeZone: string,
): WeekQuery {
  const queryKey = weekKey(mode, weekStart)
  return {
    queryKey,
    queryFn: async () => {
      const askedAtMs = loadBeganAt(client, queryKey)
      const previous = client.getQueryData<LoadedSchedule>(queryKey)
      const heldAtMs = previous?.incomplete
        ? previous.earlierAtMs
        : client.getQueryState(queryKey)?.dataUpdatedAt
      // Not spread over `previous`: what comes back is loaded, so it is not `kept`.
      const loaded = await loadWeek(source, weekStart, timeZone, previous)
      return { ...loaded, askedAtMs, earlierAtMs: loaded.incomplete ? heldAtMs : undefined }
    },
    // What is there is shown at once, and what is missing from it asked for again.
    staleTime: ({ state }) => (state.data?.incomplete ? 0 : STALE_MS),
    refetchInterval: ({ state }) => (state.data?.incomplete ? STALE_MS : false),
  }
}
