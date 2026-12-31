import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import {
  events,
  eventSeries,
  seriesMergeEvents,
  seriesMerges,
  type SeriesMergeSource,
} from '@/db/schema'
import type { Visibility } from '@/lib/schemas/visibility'
import { type SHARING_FIELDS, VISIBILITY_STRICTNESS, type MergedSharing } from '@/lib/series-merge'
import { linked } from '@/server/google-import/skip-slots'
import { addedTo, addRecordsOf } from '@/server/queries/added-events'
import { seriesFamilyOf } from '@/server/queries/series-family'

// The sharing half of a series merge and its Undo (cybond-specs#57,
// docs/agents/series-and-habits.md): moved sessions take the merged series'
// sharing, never a looser one, and Undo gives each its own back. A PLAIN
// module (docs/agents/mcp-core.md) of statements the merge (series-merge.ts)
// and the series writes (series.ts, series-edit.ts) run inside their batches:
// every one binds `user_id = userId`.

/**
 * The stricter of two visibility levels. A level's rank is its place in the
 * list, least to most strict; one Postgres does not find there ranks as the
 * strictest, so it never loosens the other.
 */
function stricter(one: SQL | AnyColumn, other: SQL | AnyColumn): SQL<Visibility> {
  const levels = sql.raw(`array[${VISIBILITY_STRICTNESS.map((level) => `'${level}'`).join(', ')}]`)
  const strictest = sql.raw(String(VISIBILITY_STRICTNESS.length))
  const rank = (level: SQL | AnyColumn): SQL =>
    sql`coalesce(array_position(${levels}, ${level}), ${strictest})`
  return sql<Visibility>`(${levels})[greatest(${rank(one)}, ${rank(other)})]`
}

/** `userId`'s events the record `mergeId` names: those a merge moved, or an add listed. */
export function recordedEvents(userId: string, mergeId: string): SQL | undefined {
  const recorded = db
    .select({ id: seriesMergeEvents.eventId })
    .from(seriesMergeEvents)
    .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'reparented')))
  return and(eq(events.userId, userId), inArray(events.id, recorded))
}

type SharingField = (typeof SHARING_FIELDS)[number]

/** An event's sharing, held to `sharing`: the stricter of the two, field by field. */
export function heldTo(sharing: Record<SharingField, SQL | AnyColumn>): Record<SharingField, SQL> {
  return {
    visibility: stricter(events.visibility, sharing.visibility),
    locationVisible: sql`${events.locationVisible} and ${sharing.locationVisible}`,
    descriptionVisible: sql`${events.descriptionVisible} and ${sharing.descriptionVisible}`,
  }
}

/** The merged series' sharing, as the values `heldTo` holds an event to. */
export function mergedValues(sharing: MergedSharing): Record<SharingField, SQL> {
  return {
    visibility: sql`${sharing.visibility}::text`,
    locationVisible: sql`${sharing.locationVisible}`,
    descriptionVisible: sql`${sharing.descriptionVisible}`,
  }
}

/**
 * The sharing and stamp of the events `where` selects, as a record keeps them
 * for Undo. One that `marked` holds for is about to be marked as set by hand: it
 * keeps its mark from before as `handBefore`.
 */
export function sharingRecord(where: SQL | undefined, marked: SQL = sql`false`): SQL {
  return sql`coalesce((select jsonb_agg(jsonb_build_object(
      'eventId', ${events.id},
      'visibility', ${events.visibility},
      'locationVisible', ${events.locationVisible},
      'descriptionVisible', ${events.descriptionVisible},
      'updatedAt', ${events.updatedAt})
      || case when ${marked} then jsonb_build_object('handBefore', ${events.sharingByHand}) else '{}'::jsonb end
      order by ${events.id})
    from ${events}
    where ${where}), '[]'::jsonb)`
}

/**
 * A private event a Google link names, which no opening of its series reaches
 * (`openable`, series.ts). The merge takes the link off, so it marks the event as
 * set by hand, which holds it the same way; one marked before is left as it is.
 */
const heldByImport = (): SQL =>
  sql`(${events.visibility} = 'private' and ${events.sharingByHand} is not true and ${linked()})`

/** Where a merge moves its events: the merged series, and each one's number there. */
interface MoveTarget {
  /** Null for an event the merged series only lists. */
  readonly seriesId: string | SQL
  /** Left out when the merged series has no extra times: every event keeps its number. */
  readonly seriesSlot?: SQL
}

/**
 * Moves the events merge `mergeId` recorded onto `target`, each taking the
 * stricter of its own sharing and the merged series' (`sharing`). In order:
 * the events locked, so none is reshared in between; each one's sharing and
 * stamp kept in its source's entry of the merge record (`sharingBefore`),
 * which Undo restores from; the move, which leaves `updated_at` alone, so an
 * event with its recorded stamp is one nobody has edited since. The caller takes
 * the import's links off after it, never before (`heldByImport`).
 */
export function moveWithSharing(
  userId: string,
  mergeId: string,
  target: MoveTarget,
  sharing: MergedSharing,
): BatchItem<'pg'>[] {
  const moved = recordedEvents(userId, mergeId)
  const before = sharingRecord(
    and(moved, sql`${events.seriesId} = (source.entry ->> 'seriesId')::uuid`),
    heldByImport(),
  )
  return [
    db.select({ id: events.id }).from(events).where(moved).orderBy(asc(events.id)).for('update'),
    db
      .update(seriesMerges)
      .set({
        sources: eachSource(sql`jsonb_build_object('sharingBefore', ${before})`),
      })
      .where(and(eq(seriesMerges.id, mergeId), eq(seriesMerges.userId, userId))),
    db
      .update(events)
      .set({
        ...target,
        ...heldTo(mergedValues(sharing)),
        sharingByHand: sql`(${heldByImport()} or ${events.sharingByHand})`,
      })
      .where(moved),
  ]
}

/** A merge record's `sources` with `added` merged into every entry, in their order. */
export function eachSource(added: SQL): SQL<SeriesMergeSource[]> {
  return sql<SeriesMergeSource[]>`(select jsonb_agg(source.entry || ${added} order by source.place)
    from jsonb_array_elements(${seriesMerges.sources}) with ordinality as source (entry, place))`
}

/** Marks every entry of `userId`'s records `where` selects: sharing was set through the series. */
export function markSharingSet(userId: string, where: SQL | undefined): BatchItem<'pg'> {
  return db
    .update(seriesMerges)
    .set({ sources: eachSource(sql`'{"sharingSet": true}'::jsonb`) })
    .where(and(eq(seriesMerges.userId, userId), where))
}

/** Marks the standing merges into `seriesIds`; an add's record (`targetCreated` false) is none. */
function sharingMark(userId: string, seriesIds: readonly string[], when?: SQL): BatchItem<'pg'> {
  return markSharingSet(
    userId,
    and(
      eq(seriesMerges.targetCreated, true),
      isNull(seriesMerges.undoneAt),
      inArray(seriesMerges.targetSeriesId, [...seriesIds]),
      when,
    ),
  )
}

/** Whether this very batch wrote the row of `userId`'s series `seriesId`: its `xmin` says so. */
export function writtenHere(userId: string, seriesId: string): SQL {
  return exists(
    db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(
        and(
          eq(eventSeries.id, seriesId),
          eq(eventSeries.userId, userId),
          sql`${eventSeries}.xmin = pg_current_xact_id()::xid`,
        ),
      ),
  )
}

/**
 * Records that `userId` set the sharing of `seriesId` themselves, when it is a
 * merged series: Undo then brings its sources back no looser than that. Its
 * caller runs it in the SAME batch as the series row's write, after it (Undo's
 * lock order: the series, then the merge), and it writes only when that write
 * did (the row's `xmin` is this transaction), so a refused or failed edit
 * leaves no mark. Not a merged series: no row.
 */
export function sharingSetMark(userId: string, seriesId: string): BatchItem<'pg'> {
  return sharingMark(userId, [seriesId], writtenHere(userId, seriesId))
}

/** Whether the merge recorded its events' sharing: one made before that undoes without it. */
export function hasSharingRecord(sources: readonly SeriesMergeSource[]): boolean {
  return sources.some((source) => source.sharingBefore !== undefined)
}

/**
 * Undo's events, still where the record `mergeId` put them (`still`): each gets
 * its recorded sharing back. One edited since (its stamp moved on) keeps the
 * stricter of that and what it has now, as whatever it holds was written under
 * that. The mark the merge itself set goes again with it, unless the event was
 * edited since: the mark may then be the person's. `held`, over `before`, names more that keep the stricter.
 */
export function eventSharingBack(
  userId: string,
  mergeId: string,
  still: SQL | undefined,
  held: SQL = sql`false`,
): BatchItem<'pg'> {
  const before = sql`(select (item.entry ->> 'eventId')::uuid as event_id,
      item.entry ->> 'visibility' as visibility,
      (item.entry ->> 'locationVisible')::boolean as location_visible,
      (item.entry ->> 'descriptionVisible')::boolean as description_visible,
      item.entry -> 'updatedAt' as updated_at,
      item.entry -> 'handBefore' as hand_before,
      source.entry -> 'sharingSet' is not null as sharing_set
    from ${seriesMerges},
      jsonb_array_elements(${seriesMerges.sources}) as source (entry),
      jsonb_array_elements(source.entry -> 'sharingBefore') as item (entry)
    where ${and(eq(seriesMerges.id, mergeId), eq(seriesMerges.userId, userId))}) as before`
  const unedited = sql`to_jsonb(${events.updatedAt}) = before.updated_at`
  const untouched = sql`(${unedited} and not ${held})`
  const shown = (column: AnyColumn, recorded: SQL): SQL =>
    sql`${recorded} and (${untouched} or ${column})`
  return db
    .update(events)
    .set({
      visibility: sql`case when ${untouched} then before.visibility else ${stricter(events.visibility, sql`before.visibility`)} end`,
      locationVisible: shown(events.locationVisible, sql`before.location_visible`),
      descriptionVisible: shown(events.descriptionVisible, sql`before.description_visible`),
      sharingByHand: sql`case when before.hand_before is not null and ${unedited}
        then (before.hand_before #>> '{}')::boolean else ${events.sharingByHand} end`,
    })
    .from(before)
    .where(and(eq(events.userId, userId), still, sql`${events.id} = before.event_id`))
}

/**
 * Undo's sources, once sharing was set through the merged series
 * (`sharingSetMark`): each takes the merged series' sharing, the strictest of
 * them all while Undo is open, so what it generates later is no looser than
 * the person set it, and the sessions the merge moved are held to it with
 * their series. A source that is itself a merged series passes the mark on to
 * its own merge. Without the mark none of these writes, and each source and
 * session keeps its own.
 */
export function sourceSharingKept(
  userId: string,
  mergeId: string,
  sourceIds: readonly string[],
  sharing: MergedSharing,
): BatchItem<'pg'>[] {
  const { visibility, locationVisible, descriptionVisible } = sharing
  // A second name, for a condition on this merge while others are written.
  const thisMerge = alias(seriesMerges, 'this_merge')
  const set = exists(
    db
      .select({ id: thisMerge.id })
      .from(thisMerge)
      .where(
        and(
          eq(thisMerge.id, mergeId),
          eq(thisMerge.userId, userId),
          sql`${thisMerge.sources} @> '[{"sharingSet": true}]'::jsonb`,
        ),
      ),
  )
  return [
    db
      .update(eventSeries)
      .set({ visibility, locationVisible, descriptionVisible })
      .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, [...sourceIds]), set)),
    db
      .update(events)
      .set(heldTo(mergedValues(sharing)))
      .where(and(recordedEvents(userId, mergeId), set)),
    sharingMark(userId, sourceIds, set),
  ]
}

/**
 * Undo's events the merged series made and Undo keeps (`eventIds`: done,
 * checked in or past), once back on their sources and those have their
 * sharing: none has a sharing of its own from before, so each is held to its
 * source's, and ends no looser than the series it goes back to.
 */
export function madeEventsHeld(userId: string, eventIds: readonly string[]): BatchItem<'pg'> {
  return db
    .update(events)
    .set(heldTo(eventSeries))
    .from(eventSeries)
    .where(
      and(
        eq(events.userId, userId),
        inArray(events.id, [...eventIds]),
        eq(eventSeries.id, events.seriesId),
        eq(eventSeries.userId, userId),
      ),
    )
}

/** The events added to `userId`'s series `seriesId`, or to one merged into it. */
export function addedToSeries(userId: string, seriesId: string): SQL {
  return addedTo(seriesFamilyOf([seriesId], userId), userId)
}

/** The upcoming pending ones of `addedToSeries`. */
function upcomingAdded(userId: string, seriesId: string, now: Date): SQL {
  return and(
    addedToSeries(userId, seriesId),
    eq(events.status, 'pending'),
    gt(events.startAt, now),
  )!
}

/**
 * Marks the records of the events added to `seriesId`, or to one merged into
 * it: the series was made stricter since, so Undo of the add gives none of
 * them a looser sharing back. `when` is the batch's own condition.
 */
export function addedSharingSet(userId: string, seriesId: string, when?: SQL): BatchItem<'pg'> {
  return markSharingSet(userId, and(addRecordsOf(seriesFamilyOf([seriesId], userId), userId), when))
}

/**
 * What a merge does to the events added to its source `seriesId`, looser than
 * the merged series: the upcoming pending ones held to `sharing`, for good.
 */
export function addedEventsHeld(
  userId: string,
  seriesId: string,
  sharing: MergedSharing,
  now: Date,
): BatchItem<'pg'>[] {
  return [
    db
      .update(events)
      .set(heldTo(mergedValues(sharing)))
      .where(upcomingAdded(userId, seriesId, now)),
    addedSharingSet(userId, seriesId),
  ]
}
