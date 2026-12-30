/** What a written event changes in the data that is loaded: its weeks, the habits and itself. */
import type { Query, QueryClient } from '@tanstack/react-query'

import { localDateOf } from '@/pure/days'
import type { EventDetail, ScheduleEvent, WriteScope } from '@/pure/types'
import type { CacheMode } from '@/storage/week-cache'

import { loadedEvent } from './check-in-changes'
import { eventKey, LoadError, wouldBring, type LoadedSchedule } from './queries'
import type { ApiFailure } from './source'

/** A series is in every week, in the habits, and in the plans of its sessions. */
const OF_A_SERIES: readonly unknown[] = ['week', 'habits', 'event']

const GONE: ApiFailure = { kind: 'refused', status: 404, code: 'not_found' }
/** The one error of an event that a write took away, told apart from a load that found none. */
const DELETED = new LoadError(GONE)

export const isDeleted = (error: Error | null): boolean => error === DELETED

export interface Written {
  readonly eventId: string
  readonly scope: WriteScope['scope']
  /** The event as the server holds it now, `gone`, or null when only a reload can tell. */
  readonly now: EventDetail | 'gone' | null
  /** The time that was asked for, when no answer came: the weeks it is in are loaded again too. */
  readonly wanted?: Pick<EventDetail, 'startAt' | 'endAt'>
}

/** The event as this week lists it, or null when it is not in this week. */
function listedIn(week: LoadedSchedule, event: EventDetail): ScheduleEvent | null {
  const { startAt, description: _description, plan: _plan, ...fields } = event
  if (startAt === null) return null
  const listed = { ...fields, startAt, localDate: localDateOf(startAt, week.timeZone) }
  // What this week lacks of other events says nothing about this one.
  return wouldBring({ ...week, truncated: false, incomplete: false }, listed) ? listed : null
}

function withEvent(week: LoadedSchedule, event: EventDetail): LoadedSchedule {
  const listed = listedIn(week, event)
  const others = week.events.filter(({ id }) => id !== event.id)
  if (listed === null) return { ...week, events: others }
  const next = others.findIndex(({ startAt }) => Date.parse(startAt) > Date.parse(listed.startAt))
  const at = next < 0 ? others.length : next
  return { ...week, events: [...others.slice(0, at), listed, ...others.slice(at)] }
}

const withoutEvent = (week: LoadedSchedule, eventId: string): LoadedSchedule => ({
  ...week,
  events: week.events.filter(({ id }) => id !== eventId),
})

/** The hashes of the queries whose answer is another one since the write. */
function touchedBy(client: QueryClient, mode: CacheMode, written: Written): ReadonlySet<string> {
  const { eventId, scope, now, wanted } = written
  const after = now === 'gone' ? null : now
  // Only its times say which weeks would list it.
  const listable = after ?? (wanted && ({ ...wanted, id: eventId } as EventDetail))
  const isInSeries = [after, loadedEvent(client, mode, eventId)].some((event) => event?.seriesId)

  const isTouched = ({ queryKey: [kind, ofMode, name], state }: Query): boolean => {
    if (ofMode !== mode) return false
    if (scope === 'series') return OF_A_SERIES.includes(kind)
    if (kind === 'event') return name === eventId
    if (kind === 'habits') return isInSeries
    if (kind !== 'week') return false
    const week = state.data as LoadedSchedule | undefined
    // A load under way can bring the state from before the write, whatever the week holds now.
    if (week === undefined || state.fetchStatus === 'fetching') return true
    return (
      week.events.some(({ id }) => id === eventId) ||
      (listable !== undefined && listedIn(week, listable) !== null)
    )
  }
  const queries = client.getQueryCache().findAll({ predicate: isTouched })
  return new Set(queries.map(({ queryHash }) => queryHash))
}

function apply(client: QueryClient, mode: CacheMode, { eventId, now }: Written): void {
  if (now === null) return
  for (const { queryKey, state } of client.getQueryCache().findAll({ queryKey: ['week', mode] })) {
    const week = state.data as LoadedSchedule | undefined
    if (week === undefined) continue
    const isListed = week.events.some(({ id }) => id === eventId)
    if (!isListed && (now === 'gone' || listedIn(week, now) === null)) continue
    const changed = now === 'gone' ? withoutEvent(week, eventId) : withEvent(week, now)
    // Keeps the time of the load: this is not a newer one.
    client.setQueryData(queryKey, changed, { updatedAt: state.dataUpdatedAt })
    // Nor was it loaded now, so a failed refresh still says so.
    const { error, errorUpdatedAt, status } = state
    if (error !== null) {
      client
        .getQueryCache()
        .find({ queryKey, exact: true })
        ?.setState({ error, errorUpdatedAt, status })
    }
  }
  const queryKey = eventKey(mode, eventId)
  if (now !== 'gone') client.setQueryData(queryKey, now)
  else forget(client, queryKey)
}

/** Drops the copy of a deleted event. A screen that shows it reads that it is gone. */
function forget(client: QueryClient, queryKey: readonly string[]): void {
  const cache = client.getQueryCache()
  const query = cache.find({ queryKey, exact: true })
  if (query === undefined) return
  if (query.getObserversCount() === 0) return cache.remove(query)
  query.setState({
    data: undefined,
    error: DELETED,
    errorUpdatedAt: Date.now(),
    status: 'error',
  })
}

/** After the server answered a write: shows what it holds, and loads all it touches again. */
export async function showWritten(
  client: QueryClient,
  mode: CacheMode,
  written: Written,
): Promise<void> {
  const hashes = touchedBy(client, mode, written)
  const touched = { predicate: ({ queryHash }: Query): boolean => hashes.has(queryHash) }
  // What was asked for before the write must not land on top of it.
  await client.cancelQueries(touched, { silent: true })
  apply(client, mode, written)
  void client.invalidateQueries(touched)
}

/**
 * After its series was deleted: the event itself. What is over or checked in stays as a single
 * event, and what is to come goes. Of a fixed one only the server knows, so that waits.
 */
export function afterSeriesDelete(
  client: QueryClient,
  mode: CacheMode,
  eventId: string,
): Pick<Written, 'now'> {
  const event = loadedEvent(client, mode, eventId)
  if (event === undefined || event.startAt === null) return { now: null }
  const isToCome =
    event.status === 'pending' && event.checkIn === null && Date.parse(event.startAt) > Date.now()
  return { now: isToCome && !event.fixed ? 'gone' : null }
}
