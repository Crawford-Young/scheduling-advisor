import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { and, asc, eq, exists, gt, inArray, isNull, not, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import {
  events,
  eventSeries,
  seriesMergeEvents,
  seriesMerges,
  type SeriesMergeSource,
} from '@/db/schema'
import { logger } from '@/lib/logger'
import { NOT_FOUND, SERIES_MERGED } from '@/lib/refusals'
import {
  addRefusalOf,
  addToSeriesSchema,
  takeOutOfSeriesSchema,
  undoAddToSeriesSchema,
} from '@/lib/series-added'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import { guardSelect, isStaleBatch } from '@/server/core/batch-guard'
import {
  eventSharingBack,
  heldTo,
  recordedEvents,
  sharingRecord,
} from '@/server/core/series-merge-sharing'
import { linked, notLinked, seriesNotLinked } from '@/server/google-import/skip-slots'
import { lockPerson } from '@/server/person-lock'
import { isAdded } from '@/server/queries/added-events'
import { seriesRoot } from '@/server/queries/series-family'

// "Add to series…" (cybond-specs#46, docs/agents/series-and-habits.md): lists
// one-off events under a series, its Undo, and taking one out again. A PLAIN
// module, never 'use server' and never client-reachable: every function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in
// src/server/actions/series-added.ts). Every statement binds
// `user_id = userId`. An added event's `series_id` stays null: only its
// sharing is ever written, and only stricter. There is no MCP or Cy tool for it.

interface Failure {
  readonly error: unknown
}

export interface AddedToSeries {
  readonly mergeId: string
  readonly seriesId: string
  readonly count: number
}
interface Done<Data> {
  readonly data: Data
}
export type AddToSeriesResult = Done<AddedToSeries> | Failure
export type UndoAddToSeriesResult = Done<{ readonly count: number }> | Failure
export type TakeOutOfSeriesResult = Done<{ readonly eventId: string }> | Failure

/** The guard: the series or an event changed since they were read. */
const ADD_STALE_MARKER = 'series_add_stale'

export const ADD_TO_SERIES_STALE =
  'This series or one of the events changed since you looked. Try again.'
export const ADD_TO_SERIES_LINKED =
  "This series comes from Google Calendar, so events can't be added to it."

/** Why the add is refused, read before it; null when nothing stands in its way. */
async function addRefusal(
  userId: string,
  seriesId: string,
  eventIds: readonly string[],
  now: Date,
): Promise<string | null> {
  const [[series], rows] = await Promise.all([
    db
      .select({
        mergedIntoId: eventSeries.mergedIntoId,
        linked: sql<boolean>`${not(seriesNotLinked())}`,
      })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))),
    db
      .select({
        title: events.title,
        startAt: events.startAt,
        status: events.status,
        inSeries: sql<boolean>`(${events.seriesId} is not null or ${isAdded(userId)})`,
        checkedIn: sql<boolean>`${hasCheckIn()}`,
        linked: sql<boolean>`${linked()}`,
      })
      .from(events)
      .where(and(eq(events.userId, userId), inArray(events.id, [...eventIds])))
      .orderBy(asc(events.title), asc(events.id)),
  ])
  if (series === undefined || rows.length !== eventIds.length) return NOT_FOUND
  if (series.mergedIntoId !== null) return SERIES_MERGED
  if (series.linked) return ADD_TO_SERIES_LINKED
  for (const row of rows) {
    const refusal = addRefusalOf(row, now)
    if (refusal !== null) return refusal
  }
  return null
}

/**
 * Adds `userId`'s one-off events `eventIds` to their series `seriesId`: each
 * keeps its date, title, place, details and reminder, stays a one-off, and is
 * listed under the series. Its sharing becomes the stricter of its own and the
 * series'. Refused with one sentence when an event is past, under way, done,
 * checked in, without a date, from Google Calendar or already in a series, and
 * when the series is Google's or was merged into another.
 *
 * ONE `db.batch`, in order: the person's lock, so two adds take turns; the
 * series row locked, so a save, a merge or a delete of it comes before or
 * after; the events locked, in id order; the guard, which refuses the batch
 * unless all still can be added; the record, with each event's sharing and
 * stamp before; the event records; the sharing, from the series' row as it is
 * now. `updated_at` stays, so Undo can tell an event edited since.
 */
export async function addToSeriesFor(userId: string, input: unknown): Promise<AddToSeriesResult> {
  const parsed = addToSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { seriesId, eventIds } = parsed.data
  const now = new Date()
  const refusal = await addRefusal(userId, seriesId, eventIds, now)
  if (refusal !== null) return { error: refusal }

  const mergeId = randomUUID()
  const theSeries = and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId))
  const theEvents = and(eq(events.userId, userId), inArray(events.id, eventIds))
  const addable = and(
    theEvents,
    isNull(events.seriesId),
    eq(events.status, 'pending'),
    gt(events.startAt, now),
    noCheckIn(),
    notLinked(),
    not(isAdded(userId)),
  )
  const stands = exists(
    db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(theSeries, isNull(eventSeries.mergedIntoId), seriesNotLinked())),
  )
  try {
    await db.batch([
      lockPerson(userId),
      db.select({ id: eventSeries.id }).from(eventSeries).where(theSeries).for('update'),
      db
        .select({ id: events.id })
        .from(events)
        .where(theEvents)
        .orderBy(asc(events.id))
        .for('update'),
      db
        .select({
          matched: guardSelect(ADD_STALE_MARKER, sql`count(*) = ${eventIds.length} and ${stands}`),
        })
        .from(events)
        .where(addable),
      db.insert(seriesMerges).values({
        id: mergeId,
        userId,
        targetSeriesId: seriesId,
        targetCreated: false,
        sources: sql<SeriesMergeSource[]>`(select jsonb_build_array(jsonb_build_object(
          'seriesId', ${eventSeries.id},
          'untilBefore', null,
          'updatedAtBefore', ${eventSeries.updatedAt},
          'sharingBefore', ${sharingRecord(theEvents)}))
          from ${eventSeries} where ${theSeries})`,
        mergedAt: now,
      }),
      db.insert(seriesMergeEvents).values(
        eventIds.map((eventId) => ({
          mergeId,
          eventId,
          fromSeriesId: null,
          kind: 'reparented' as const,
        })),
      ),
      db.update(events).set(heldTo(eventSeries)).from(eventSeries).where(and(theEvents, theSeries)),
    ])
  } catch (error) {
    if (isStaleBatch(error, ADD_STALE_MARKER)) return { error: ADD_TO_SERIES_STALE }
    throw error
  }
  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, seriesId, mergeId, count: eventIds.length }, 'Events added to series')
  return { data: { mergeId, seriesId, count: eventIds.length } }
}

/** The record of `userId`'s add `mergeId`: never one of a merge. */
function theAdd(userId: string, mergeId: string): SQL | undefined {
  return and(
    eq(seriesMerges.id, mergeId),
    eq(seriesMerges.userId, userId),
    eq(seriesMerges.targetCreated, false),
  )
}

/**
 * Undoes `userId`'s add `mergeId`: the events still listed by it are loose
 * one-offs again, each with the sharing it had before. One edited since, or
 * whose series was made stricter since (the record's mark), keeps the stricter
 * of that and what it has now.
 *
 * ONE `db.batch`: the series row locked first (the merged series', once it was
 * merged into one), as a save of it takes it before its events; the events
 * locked, in id order; the sharing; the record, which takes its event records
 * with it.
 */
export async function undoAddToSeriesFor(
  userId: string,
  input: unknown,
): Promise<UndoAddToSeriesResult> {
  const parsed = undoAddToSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { mergeId } = parsed.data
  const [record] = await db
    .select({ seriesId: seriesMerges.targetSeriesId })
    .from(seriesMerges)
    .where(theAdd(userId, mergeId))
  if (record === undefined) return { error: NOT_FOUND }

  const listed = and(recordedEvents(userId, mergeId), isNull(events.seriesId))
  let count: number
  try {
    const [, stood] = await db.batch([
      db
        .select({ id: eventSeries.id })
        .from(eventSeries)
        .where(
          and(
            inArray(eventSeries.id, seriesRoot(sql`${record.seriesId}::uuid`, userId)),
            eq(eventSeries.userId, userId),
          ),
        )
        .for('update'),
      db.select({ id: events.id }).from(events).where(listed).orderBy(asc(events.id)).for('update'),
      eventSharingBack(userId, mergeId, listed, sql`before.sharing_set`),
      db.delete(seriesMerges).where(theAdd(userId, mergeId)),
    ])
    count = stood.length
  } catch (error) {
    if (isStaleBatch(error, ADD_STALE_MARKER)) return { error: ADD_TO_SERIES_STALE }
    throw error
  }
  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, seriesId: record.seriesId, mergeId, count }, 'Add to series undone')
  return { data: { count } }
}

/**
 * Takes `userId`'s added event out of its series: a loose one-off again, its
 * sharing as it is now. Nothing of the event is written.
 */
export async function takeOutOfSeriesFor(
  userId: string,
  input: unknown,
): Promise<TakeOutOfSeriesResult> {
  const parsed = takeOutOfSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { eventId } = parsed.data
  const adds = db
    .select({ id: seriesMerges.id })
    .from(seriesMerges)
    .where(and(eq(seriesMerges.userId, userId), eq(seriesMerges.targetCreated, false)))
  const taken = await db
    .delete(seriesMergeEvents)
    .where(and(eq(seriesMergeEvents.eventId, eventId), inArray(seriesMergeEvents.mergeId, adds)))
    .returning({ eventId: seriesMergeEvents.eventId })
  if (taken.length === 0) return { error: NOT_FOUND }
  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, eventId }, 'Event taken out of series')
  return { data: { eventId } }
}
