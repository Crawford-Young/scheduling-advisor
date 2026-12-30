import { useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { useCallback, useRef } from 'react'

import type { SaveCheckInRequest } from '@/api/contract'
import { localDateOf } from '@/pure/days'
import type { CheckIn, EventDetail, Habits } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import { useData } from './DataProvider'
import { eventKey, habitsKey, type LoadedSchedule } from './queries'
import type { ApiFailure } from './source'

export type SaveResult =
  | {
      readonly ok: true
      /** Whether the server has it, or the phone keeps it until it can be sent. */
      readonly delivery: 'sent' | 'waiting'
      /** The event had a check-in made after this one, and holds that. */
      readonly keptNewer?: CheckIn
    }
  /** `refused` is for good; after any other the same check-in can be tried again. */
  | ({ readonly ok: false } & ApiFailure)

/** Never rejects. */
export type SaveCheckIn = (eventId: string, request: SaveCheckInRequest) => Promise<SaveResult>

/** What a check-in can change: the event and its week, the habits, the plans of later sessions. */
const TOUCHED: readonly unknown[] = ['week', 'habits', 'event']

const statusAfter = ({ answer }: CheckIn): EventDetail['status'] =>
  answer === 'did' ? 'completed' : 'pending'

function counted(habits: Habits, before: EventDetail, checkIn: CheckIn): Habits {
  if (before.startAt === null) return habits
  const date = localDateOf(before.startAt, habits.timeZone)
  if (date < habits.weekStart || date > habits.weekEnd) return habits
  const change =
    Number(statusAfter(checkIn) === 'completed') - Number(before.status === 'completed')
  return {
    ...habits,
    habits: habits.habits.map((habit) =>
      habit.id === before.seriesId
        ? { ...habit, completedThisWeek: Math.max(0, habit.completedThisWeek + change) }
        : habit,
    ),
  }
}

/** Puts the check-in into what is loaded, so it shows before the reload, which replaces it. */
function apply(client: QueryClient, mode: CacheMode, eventId: string, checkIn: CheckIn): void {
  /** Keeps the time of the load: this is not a newer one. */
  const change = <T>(key: readonly unknown[], update: (data: T) => T): void => {
    for (const { queryKey, state } of client.getQueryCache().findAll({ queryKey: key })) {
      if (state.data === undefined) continue
      client.setQueryData(queryKey, update(state.data as T), { updatedAt: state.dataUpdatedAt })
    }
  }
  const after = { status: statusAfter(checkIn), checkIn }

  const before = client.getQueryData<EventDetail>(eventKey(mode, eventId))
  if (before !== undefined) {
    change<Habits>(habitsKey(mode), (habits) => counted(habits, before, checkIn))
  }
  change<EventDetail>(eventKey(mode, eventId), (event) => ({ ...event, ...after }))
  change<LoadedSchedule>(['week', mode], (week) => ({
    ...week,
    events: week.events.map((event) => (event.id === eventId ? { ...event, ...after } : event)),
  }))
}

const saysTheSame = (one: SaveCheckInRequest, other: SaveCheckInRequest): boolean =>
  JSON.stringify({ ...one, checkedInAt: '' }) === JSON.stringify({ ...other, checkedInAt: '' })

/** The one way a check-in leaves a screen. */
export function useSaveCheckIn(): SaveCheckIn {
  const { mode, source } = useData()
  const client = useQueryClient()
  // The last one sent for each event that the server has not answered for good.
  const open = useRef(new Map<string, SaveCheckInRequest>())

  return useCallback(
    async (eventId, tapped) => {
      // It may have arrived all the same. With the moment of the first tap the server can tell.
      const before = open.current.get(eventId)
      const request = before !== undefined && saysTheSame(before, tapped) ? before : tapped
      open.current.set(eventId, request)
      const answer = await source.saveCheckIn(eventId, request)
      const isFinal = answer.ok || answer.error.kind === 'refused'
      if (isFinal && open.current.get(eventId) === request) open.current.delete(eventId)
      if (!answer.ok && answer.error.kind !== 'refused') return { ok: false, ...answer.error }

      const touched = {
        predicate: ({ queryKey: [kind, ofMode] }: Query) =>
          ofMode === mode && TOUCHED.includes(kind),
      }
      // What was asked for before the check-in must not land on top of it.
      await client.cancelQueries(touched, { silent: true })
      if (answer.ok) apply(client, mode, eventId, answer.data.checkIn)
      void client.invalidateQueries(touched)

      if (!answer.ok) return { ok: false, ...answer.error }
      const { outcome, checkIn } = answer.data
      return outcome === 'kept_newer'
        ? { ok: true, delivery: 'sent', keptNewer: checkIn }
        : { ok: true, delivery: 'sent' }
    },
    [client, mode, source],
  )
}
