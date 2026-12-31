import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import {
  editedTime,
  type ApiErrorCode,
  type ApiEvent,
  type CreateEventRequest,
  type CreateEventResponse,
  type DeleteEventQuery,
  type DeleteEventResponse,
  type EditEventRequest,
  type EditEventResponse,
  type SeriesDeletePreview,
} from '@/lib/api-v1/contract'
import { unwrapQueryError } from '@/lib/db-errors'
import { changesTime, instantMs } from '@/lib/event-time-change'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { NOT_FOUND, NO_TIME, SERIES_MERGED } from '@/lib/refusals'
import {
  SERIES_DAYS_ERROR,
  SERIES_EDIT_FAILED,
  SERIES_FIXED_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
} from '@/lib/schemas/event-bulk'
import { DEFAULT_TIME_ZONE } from '@/lib/series-generation'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { getAppEventFor } from '@/server/core/app-reads'
import { createEventFor, deleteEventFor, INSERT_FAILED, updateEventFor } from '@/server/core/events'
import { SINGLE_ROW_LIMIT } from '@/server/core/read-rows'
import { countKeptFixedOccurrencesFor, deleteSeriesFor } from '@/server/core/series'
import type { EventRow } from '@/server/row-columns'
import { addedAtDeleteFor } from '@/server/core/series-added-delete'
import {
  NOT_IN_SERIES,
  ruleTimeOf,
  updateSeriesOccurrencesFor,
  wallClockDay,
  wallLength,
} from '@/server/core/series-edit'

// The phone app's calendar writes (cybond-specs#69, docs/agents/api-v1.md). A
// PLAIN module, never 'use server' and never client-reachable: it takes the
// caller's `userId`, which the route read from the verified token row.
//
// Every write goes through the core function the web app's action calls, so the
// rules of sharing, plans and reminders are the web app's, and those of fixed
// events but for `allowFixed`. What is added here is what a phone needs: a
// repeat of a write that took effect is a success that writes nothing, a time
// changed elsewhere answers the event as it is now, and each refusal has a code
// of its own.

interface Refused {
  readonly refusal: ApiErrorCode
  /** With `event_changed` and `already_exists`: the event as stored now. */
  readonly event?: ApiEvent
}
interface Done<Answer> {
  readonly data: Answer
}
export type AppWriteResult<Answer> = Done<Answer> | Refused

/**
 * How often one edit reads and decides. A write that finds the event changed
 * since the read decides again on what is there now; each time, another write
 * got through, so this many in a row is a fault, not a queue.
 */
const MAX_TRIES = 3
const SECONDS_PER_MINUTE = 60

const FIELD_KEYS = ['title', 'location', 'description', 'color', 'fixed'] as const
const TIME_KEYS = ['startAt', 'endAt', 'allDay'] as const
const SENT_KEYS = [...FIELD_KEYS, ...TIME_KEYS] as const
type FieldKey = (typeof FIELD_KEYS)[number]
type SentKey = (typeof SENT_KEYS)[number]

interface CoreDone {
  readonly data: unknown
}
interface CoreRefused {
  readonly error: unknown
}
/** What the core functions answer, as far as this module reads it. */
type CoreAnswer = CoreDone | CoreRefused

/** What each answer of the core functions becomes; any other text is `server_error`. */
const REFUSAL_OF: ReadonlyMap<unknown, ApiErrorCode> = new Map([
  [NOT_FOUND, 'not_found'],
  [INSERT_FAILED, 'not_saved'],
  [FIXED_EVENT_ERROR, 'event_fixed'],
  [NOT_IN_SERIES, 'not_in_series'],
  [NO_TIME, 'no_start_time'],
  [SERIES_MERGED, 'series_merged'],
  [SERIES_FIXED_ERROR, 'series_has_fixed'],
  [SERIES_DAYS_ERROR, 'series_repeats_by_date'],
  [SERIES_VARIANT_DAYS_ERROR, 'series_days_differ'],
  [SERIES_VARIANT_SLOT_ERROR, 'series_past_midnight'],
])

/** The answers of an edit whose row, or series, is no longer the one it was decided on. */
const DECIDE_AGAIN: ReadonlySet<unknown> = new Set([
  TIME_CHANGED_ELSEWHERE,
  FIXED_EVENT_ERROR,
  SERIES_EDIT_FAILED,
])

/** The core functions validate on their own too, and answer that as an object. */
function refusalOf(error: unknown): Refused {
  if (typeof error === 'object') return { refusal: 'invalid_request' }
  return { refusal: REFUSAL_OF.get(error) ?? 'server_error' }
}

/** Runs one write; an error it throws is logged by its name, never with what it holds. */
async function guarded<Answer>(
  name: string,
  userId: string,
  eventId: string,
  write: () => Promise<AppWriteResult<Answer>>,
): Promise<AppWriteResult<Answer>> {
  try {
    return await write()
  } catch (error) {
    logger.error({ userId, eventId, errorName: errorName(unwrapQueryError(error)) }, name)
    return { refusal: 'server_error' }
  }
}

/** The event as the reads show it, so every answer has one shape. */
async function shownEvent(userId: string, eventId: string): Promise<AppWriteResult<ApiEvent>> {
  const read = await getAppEventFor(userId, eventId)
  return 'error' in read ? refusalOf(read.error) : read
}

/** `refusal` with the event as stored now, or why that does not read. */
async function refusedWithEvent(
  refusal: 'event_changed' | 'already_exists',
  userId: string,
  eventId: string,
): Promise<Refused> {
  const shown = await shownEvent(userId, eventId)
  return 'refusal' in shown ? shown : { refusal, event: shown.data }
}

/** Whether `stored` is the event `asked` makes, field for field. */
function isAsAsked(stored: EventRow, asked: CreateEventRequest): boolean {
  return (
    stored.title === asked.title &&
    instantMs(stored.startAt) === instantMs(asked.startAt) &&
    instantMs(stored.endAt) === instantMs(asked.endAt) &&
    stored.allDay === (asked.allDay ?? false) &&
    stored.location === (asked.location ?? null) &&
    stored.description === (asked.description ?? null) &&
    stored.color === (asked.color ?? null) &&
    stored.fixed === (asked.fixed ?? false)
  )
}

/**
 * Creates one event of `userId`'s under the id the app made. The same request
 * again, at the same moment too, makes nothing and answers that event. The id
 * with other content than the caller's stored event answers `already_exists`
 * with it, and one that cannot be used answers `not_saved`, which says no more.
 */
export async function createAppEventFor(
  userId: string,
  asked: CreateEventRequest,
): Promise<AppWriteResult<CreateEventResponse>> {
  return guarded('createAppEvent failed', userId, asked.id, async () => {
    const created = await createEventFor(userId, asked)
    if ('error' in created) return refusalOf(created.error)
    if (!isAsAsked(created.data, asked)) {
      return refusedWithEvent('already_exists', userId, asked.id)
    }
    const shown = await shownEvent(userId, asked.id)
    return 'refusal' in shown ? shown : { data: { event: shown.data } }
  })
}

type StoredEvent = Pick<
  EventRow,
  FieldKey | 'startAt' | 'endAt' | 'allDay' | 'seriesId' | 'seriesSlot' | 'movedFromAt'
>
type StoredSeries = Pick<
  typeof eventSeries.$inferSelect,
  | FieldKey
  | 'freq'
  | 'weekdays'
  | 'startMinutes'
  | 'durationMin'
  | 'timeZone'
  | 'dayVariants'
  | 'slots'
  | 'mergedIntoId'
>
interface Stored {
  readonly event: StoredEvent
  readonly series: StoredSeries | null
}

/** The event, and its series if it has one, in one read: only the caller's. */
async function storedEvent(userId: string, eventId: string): Promise<Stored | null> {
  if (!z.guid().safeParse(eventId).success) return null
  const [row] = await db
    .select({
      event: {
        title: events.title,
        startAt: events.startAt,
        endAt: events.endAt,
        allDay: events.allDay,
        location: events.location,
        description: events.description,
        color: events.color,
        fixed: events.fixed,
        seriesId: events.seriesId,
        seriesSlot: events.seriesSlot,
        movedFromAt: events.movedFromAt,
      },
      series: {
        title: eventSeries.title,
        location: eventSeries.location,
        description: eventSeries.description,
        color: eventSeries.color,
        fixed: eventSeries.fixed,
        freq: eventSeries.freq,
        weekdays: eventSeries.weekdays,
        startMinutes: eventSeries.startMinutes,
        durationMin: eventSeries.durationMin,
        timeZone: eventSeries.timeZone,
        dayVariants: eventSeries.dayVariants,
        slots: eventSeries.slots,
        mergedIntoId: eventSeries.mergedIntoId,
      },
    })
    .from(events)
    .leftJoin(eventSeries, and(eq(eventSeries.id, events.seriesId), eq(eventSeries.userId, userId)))
    .where(and(eq(events.id, eventId), eq(events.userId, userId)))
    .limit(SINGLE_ROW_LIMIT)
  return row ?? null
}

/** The series of a stored event, when it is the one the app showed; else why the write stops. */
async function shownSeries(
  userId: string,
  eventId: string,
  { event, series }: Stored,
  seriesSeen: string | undefined,
): Promise<StoredSeries | Refused> {
  if (series === null) return { refusal: 'not_in_series' }
  if (event.seriesId !== seriesSeen) return refusedWithEvent('event_changed', userId, eventId)
  return series.mergedIntoId === null ? series : { refusal: 'series_merged' }
}

/** Whether `stored` has every field beside the time that was sent. */
function hasFields(stored: Pick<StoredEvent, FieldKey>, asked: EditEventRequest): boolean {
  return FIELD_KEYS.every((key) => asked[key] === undefined || asked[key] === stored[key])
}

/**
 * Whether the rule of a series already has the move or resize its event shows,
 * so that "All in series" took effect and is only being repeated. False where
 * the rule cannot tell: an event moved by itself before, and all day alone.
 */
function ruleHasTime(event: StoredEvent, series: StoredSeries, seen: EventTime): boolean {
  const { startAt, endAt, movedFromAt } = event
  if (movedFromAt !== null || startAt === null || endAt === null) return false
  if (seen.startAt === null || seen.endAt === null) return false
  if (!changesTime({ startAt: seen.startAt, endAt: seen.endAt }, event)) return false

  const zone = resolveViewerTimeZone(series.timeZone ?? DEFAULT_TIME_ZONE)
  const { weekday, minutes } = wallClockDay(zone, startAt)
  if (series.freq === 'weekly' && series.weekdays?.includes(weekday) !== true) return false
  const rule = ruleTimeOf(series, weekday, event.seriesSlot)
  if (rule.startMinutes !== minutes) return false
  const length = wallLength(zone, startAt, endAt)
  // A move keeps every day's own length, so only a new one is compared.
  const resized = length !== wallLength(zone, new Date(seen.startAt), new Date(seen.endAt))
  return !resized || Math.round(length / SECONDS_PER_MINUTE) === rule.durationMin
}

/**
 * Whether what was asked is how things already are, with nothing left to write.
 * Fields that equal both this event and the series row count as unchanged, so
 * sessions that differ on them stay as they are.
 */
function alreadyAsAsked(
  event: StoredEvent,
  series: StoredSeries | null,
  asked: EditEventRequest,
  target: EventTime,
): boolean {
  const sendsTime = TIME_KEYS.some((key) => asked[key] !== undefined)
  if (!hasFields(event, asked) || (sendsTime && changesTime(target, event))) return false
  if (series === null) return true
  if (!hasFields(series, asked)) return false
  return !changesTime(target, asked.timeSeen) || ruleHasTime(event, series, asked.timeSeen)
}

/** The keys of `keys` that were sent; one left out is never written. */
function sentOf<Key extends SentKey>(
  asked: EditEventRequest,
  keys: readonly Key[],
): Partial<Pick<EditEventRequest, Key>> {
  return Object.fromEntries(
    keys.filter((key) => asked[key] !== undefined).map((key) => [key, asked[key]]),
  ) as Partial<Pick<EditEventRequest, Key>>
}

function sendsOnlyFixed(asked: EditEventRequest): boolean {
  return Object.keys(sentOf(asked, SENT_KEYS)).join() === 'fixed'
}

interface EditDecision {
  readonly target: EventTime
  /** Whether a fixed event may be written. */
  readonly confirmed: boolean
  readonly fixed: boolean
}

/** One edit, sent to the core function its scope has in the web app. */
async function writeEdit(
  userId: string,
  eventId: string,
  asked: EditEventRequest,
  { target, confirmed, fixed }: EditDecision,
): Promise<CoreAnswer> {
  const { timeSeen } = asked
  if (asked.scope === 'event') {
    return updateEventFor(
      userId,
      { id: eventId, ...sentOf(asked, SENT_KEYS), timeSeen },
      { confirmedFixed: confirmed },
    )
  }
  const fields = sentOf(asked, FIELD_KEYS)
  return updateSeriesOccurrencesFor(
    userId,
    {
      eventId,
      timeSeen,
      ...(changesTime(target, timeSeen) && {
        startAt: target.startAt,
        endAt: target.endAt,
        ...sentOf(asked, ['allDay']),
      }),
      ...(Object.keys(fields).length > 0 && { fields }),
      // As the web app: a yes about this event, never about another fixed one.
      ...(fixed && { allowFixed: true }),
    },
    { shownSeriesId: asked.seriesSeen },
  )
}

/** Reads and decides once; null when the event changed before the write reached it. */
async function editOnce(
  userId: string,
  eventId: string,
  asked: EditEventRequest,
): Promise<AppWriteResult<EditEventResponse> | null> {
  const stored = await storedEvent(userId, eventId)
  if (stored === null) return { refusal: 'not_found' }
  const { event } = stored
  const series =
    asked.scope === 'series' ? await shownSeries(userId, eventId, stored, asked.seriesSeen) : null
  if (series !== null && 'refusal' in series) return series

  const answer = async (
    outcome: EditEventResponse['outcome'],
  ): Promise<AppWriteResult<EditEventResponse>> => {
    const shown = await shownEvent(userId, eventId)
    return 'refusal' in shown ? shown : { data: { outcome, event: shown.data } }
  }
  const target = editedTime(asked, asked.timeSeen)
  if (alreadyAsAsked(event, series, asked, target)) return answer('unchanged')
  if (changesTime(asked.timeSeen, event)) {
    return refusedWithEvent('event_changed', userId, eventId)
  }
  // The web app asks before any change of a fixed event but its lock itself.
  const confirmed = asked.allowFixed === true || (series === null && sendsOnlyFixed(asked))
  if (event.fixed && !confirmed) return { refusal: 'event_fixed' }

  // A session without the lock can take it off its series, but `fixed: false`
  // from there is no yes to moving the fixed ones in the same request.
  const { fixed: lock, ...withoutLock } = asked
  const moves = changesTime(target, asked.timeSeen)
  if (series?.fixed === true && !event.fixed && lock === false && moves) {
    return { refusal: 'series_has_fixed' }
  }
  // The core takes any `fixed: false` as that yes, so an unchanged one is not sent.
  const lockUnchanged = series !== null && lock === event.fixed && lock === series.fixed

  const written = await writeEdit(userId, eventId, lockUnchanged ? withoutLock : asked, {
    target,
    confirmed,
    fixed: event.fixed,
  })
  if (!('error' in written)) return answer('saved')
  return DECIDE_AGAIN.has(written.error) ? null : refusalOf(written.error)
}

/**
 * Changes one event of `userId`'s, or its whole series from now on, as the web
 * app's save of the same scope does: only what was sent. What already is as
 * asked answers `unchanged`, whatever time was seen, so a repeat is a success.
 * Else a time that is not the one seen answers `event_changed` with the event.
 */
export async function editAppEventFor(
  userId: string,
  eventId: string,
  asked: EditEventRequest,
): Promise<AppWriteResult<EditEventResponse>> {
  return guarded('editAppEvent failed', userId, eventId, async () => {
    for (let tries = 0; tries < MAX_TRIES; tries += 1) {
      const result = await editOnce(userId, eventId, asked)
      if (result !== null) return result
    }
    throw new Error('The event kept changing')
  })
}

/**
 * Deletes one event of `userId`'s, or the series the app showed it in with its
 * upcoming sessions, as the web app's delete does: events added to the series
 * stay, as do sessions that are past, checked in or fixed on their own.
 */
export async function deleteAppEventFor(
  userId: string,
  eventId: string,
  { scope, seriesSeen, allowFixed }: DeleteEventQuery,
): Promise<AppWriteResult<DeleteEventResponse>> {
  return guarded('deleteAppEvent failed', userId, eventId, async () => {
    const stored = await storedEvent(userId, eventId)
    if (stored === null) return { refusal: 'not_found' }
    const confirmed = allowFixed === 'true'
    let deleted: CoreAnswer
    if (scope === 'event') {
      deleted = await deleteEventFor(userId, { id: eventId }, { confirmedFixed: confirmed })
    } else {
      const series = await shownSeries(userId, eventId, stored, seriesSeen)
      if ('refusal' in series) return series
      if (!confirmed && (stored.event.fixed || series.fixed)) return { refusal: 'event_fixed' }
      deleted = await deleteSeriesFor(userId, { id: seriesSeen, mode: 'deleteFuture' })
    }
    return 'error' in deleted ? refusalOf(deleted.error) : { data: { outcome: 'deleted' } }
  })
}

/** What "All in series" would leave behind: the counts the web app's delete question names. */
export async function getSeriesDeletePreviewFor(
  userId: string,
  eventId: string,
): Promise<AppWriteResult<SeriesDeletePreview>> {
  return guarded('getSeriesDeletePreview failed', userId, eventId, async () => {
    const stored = await storedEvent(userId, eventId)
    if (stored === null) return { refusal: 'not_found' }
    const { series } = stored
    const { seriesId } = stored.event
    if (series === null || seriesId === null) return { refusal: 'not_in_series' }
    if (series.mergedIntoId !== null) return { refusal: 'series_merged' }
    const [kept, added] = await Promise.all([
      countKeptFixedOccurrencesFor(userId, { id: seriesId, kind: 'delete' }),
      addedAtDeleteFor(userId, seriesId),
    ])
    if ('error' in kept) return refusalOf(kept.error)
    return {
      data: {
        seriesId,
        title: series.title,
        fixed: series.fixed,
        keptSessions: kept.data.count,
        keptAddedEvents: added.count,
      },
    }
  })
}
