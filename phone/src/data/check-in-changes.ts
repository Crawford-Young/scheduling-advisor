/** What a check-in changes in the data that is loaded: its event, the week and the habit's count. */
import type { Query, QueryClient } from '@tanstack/react-query'

import type { SaveCheckInRequest } from '@/api/contract'
import { localDateOf } from '@/pure/days'
import type { CheckIn, EventDetail, Habits, ScheduleEvent } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import { eventKey, habitsKey, type LoadedSchedule } from './queries'

type AnyEvent = EventDetail | ScheduleEvent

/** What a check-in can change: the event and its week, the habits, the plans of later sessions. */
const TOUCHED: readonly unknown[] = ['week', 'habits', 'event']

export function answerOf(request: SaveCheckInRequest): CheckIn['answer'] {
  if (request.kind === 'day') return request.answer
  return request.results.some(({ status }) => status !== 'skipped') ? 'did' : 'didnt'
}

/** What the server will hold once it has the request. */
export function checkInFrom(request: SaveCheckInRequest): CheckIn {
  return request.kind === 'day'
    ? { ...request, note: request.note ?? null }
    : { ...request, answer: answerOf(request) }
}

const statusAfter = ({ answer }: CheckIn): AnyEvent['status'] =>
  answer === 'did' ? 'completed' : 'pending'

export function withCheckIn<T extends AnyEvent>(event: T, checkIn: CheckIn): T {
  return { ...event, status: statusAfter(checkIn), checkIn }
}

/** The event as loaded last, on its own or in a week. */
export function loadedEvent(
  client: QueryClient,
  mode: CacheMode,
  eventId: string,
): AnyEvent | undefined {
  const detail = client.getQueryState<EventDetail>(eventKey(mode, eventId))
  const weeks = client.getQueryCache().findAll({ queryKey: ['week', mode] })
  const found = weeks.map(({ state }) => ({
    atMs: state.dataUpdatedAt,
    event: (state.data as LoadedSchedule | undefined)?.events.find(({ id }) => id === eventId),
  }))
  return [{ atMs: detail?.dataUpdatedAt ?? 0, event: detail?.data }, ...found]
    .filter(({ event }) => event !== undefined)
    .sort((one, other) => other.atMs - one.atMs)[0]?.event
}

/** By the habit's id: how many more it counts this week with these check-ins. */
export type CountChanges = Readonly<Record<string, number>>

export interface EventCheckIn {
  readonly eventId: string
  readonly checkIn: CheckIn
}

export function countChanges(
  client: QueryClient,
  mode: CacheMode,
  { timeZone, weekStart, weekEnd }: Habits,
  checkIns: readonly EventCheckIn[],
): CountChanges {
  const changes: Record<string, number> = {}
  for (const { eventId, checkIn } of checkIns) {
    const event = loadedEvent(client, mode, eventId)
    if (!event?.seriesId || event.startAt === null) continue
    const date = localDateOf(event.startAt, timeZone)
    if (date < weekStart || date > weekEnd) continue
    const change =
      Number(statusAfter(checkIn) === 'completed') - Number(event.status === 'completed')
    if (change !== 0) changes[event.seriesId] = (changes[event.seriesId] ?? 0) + change
  }
  return changes
}

export function withCounts<T extends Habits>(habits: T, changes: CountChanges): T {
  if (Object.keys(changes).length === 0) return habits
  return {
    ...habits,
    habits: habits.habits.map((habit) => ({
      ...habit,
      completedThisWeek: Math.max(0, habit.completedThisWeek + (changes[habit.id] ?? 0)),
    })),
  }
}

/** Puts a check-in the server holds into what is loaded, so it shows before the reload. */
function apply(client: QueryClient, mode: CacheMode, { eventId, checkIn }: EventCheckIn): void {
  /** Keeps the time of the load: this is not a newer one. */
  const change = <T>(key: readonly unknown[], update: (data: T) => T): void => {
    for (const { queryKey, state } of client.getQueryCache().findAll({ queryKey: key })) {
      if (state.data === undefined) continue
      client.setQueryData(queryKey, update(state.data as T), { updatedAt: state.dataUpdatedAt })
    }
  }
  // The habits first: their change is told from the event as it was.
  change<Habits>(habitsKey(mode), (habits) =>
    withCounts(habits, countChanges(client, mode, habits, [{ eventId, checkIn }])),
  )
  change<EventDetail>(eventKey(mode, eventId), (event) => withCheckIn(event, checkIn))
  change<LoadedSchedule>(['week', mode], (week) => ({
    ...week,
    events: week.events.map((event) =>
      event.id === eventId ? withCheckIn(event, checkIn) : event,
    ),
  }))
}

/** After the server answered check-ins: shows those it holds, and loads all they touch again. */
export async function showAnswered(
  client: QueryClient,
  mode: CacheMode,
  held: readonly EventCheckIn[],
): Promise<void> {
  const touched = {
    predicate: ({ queryKey: [kind, ofMode] }: Query) => ofMode === mode && TOUCHED.includes(kind),
  }
  // What was asked for before the check-in must not land on top of it.
  await client.cancelQueries(touched, { silent: true })
  for (const one of held) apply(client, mode, one)
  void client.invalidateQueries(touched)
}
