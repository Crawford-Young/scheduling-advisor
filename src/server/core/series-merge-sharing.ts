import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNull,
  ne,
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
import { VISIBILITY_STRICTNESS, type MergedSharing, type MergedTarget } from '@/lib/series-merge'
import { hasCheckIn } from '@/server/check-in-kept'

// The sharing half of a series merge and its Undo (cybond-specs#57,
// docs/agents/series-and-habits.md): moved sessions take the merged series'
// sharing, never a looser one, and Undo gives each its own back. Tracking and
// fixed go with it: the merge turns them on, never off, and Undo turns off
// what the merge turned on. A PLAIN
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

/** Whose events merge `mergeId` moved: `userId`'s, by its records. */
function movedEvents(userId: string, mergeId: string): SQL | undefined {
  const recorded = db
    .select({ id: seriesMergeEvents.eventId })
    .from(seriesMergeEvents)
    .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'reparented')))
  return and(eq(events.userId, userId), inArray(events.id, recorded))
}

type SharingField = keyof Omit<MergedSharing, 'mixed'>

/** An event's sharing, held to `sharing`: the stricter of the two, field by field. */
function heldTo(sharing: Record<SharingField, SQL | AnyColumn>): Record<SharingField, SQL> {
  return {
    visibility: stricter(events.visibility, sharing.visibility),
    locationVisible: sql`${events.locationVisible} and ${sharing.locationVisible}`,
    descriptionVisible: sql`${events.descriptionVisible} and ${sharing.descriptionVisible}`,
  }
}

/** The merged series' sharing, as the values `heldTo` holds an event to. */
function mergedValues(sharing: Pick<MergedTarget, SharingField>): Record<SharingField, SQL> {
  return {
    visibility: sql`${sharing.visibility}::text`,
    locationVisible: sql`${sharing.locationVisible}`,
    descriptionVisible: sql`${sharing.descriptionVisible}`,
  }
}

/**
 * Moves the events merge `mergeId` recorded onto `targetId`, each taking the
 * stricter of its own sharing and the merged series' (`target`), and turning
 * tracking and fixed on where the merged series has them (an event with one
 * the series lacks keeps it). In order: the events locked, so none changes in
 * between; each one's sharing and stamp (`sharingBefore`), and the ids each
 * flag is about to be turned on for (`trackedOn`, `fixedOn`), kept in its
 * source's entry of the merge record, which Undo restores from; the move,
 * which leaves `updated_at` alone, so an event with its recorded stamp is one
 * nobody has edited since.
 */
export function moveWithSharing(
  userId: string,
  mergeId: string,
  targetId: string,
  target: MergedTarget,
): BatchItem<'pg'>[] {
  const moved = movedEvents(userId, mergeId)
  const turnedOn = (on: boolean, flag: AnyColumn): SQL =>
    sql`coalesce(jsonb_agg(${events.id} order by ${events.id}) filter (where ${on} and not ${flag}), '[]'::jsonb)`
  const before = sql`(select jsonb_build_object(
      'sharingBefore', coalesce(jsonb_agg(jsonb_build_object(
        'eventId', ${events.id},
        'visibility', ${events.visibility},
        'locationVisible', ${events.locationVisible},
        'descriptionVisible', ${events.descriptionVisible},
        'updatedAt', ${events.updatedAt}) order by ${events.id}), '[]'::jsonb),
      'trackedOn', ${turnedOn(target.tracked, events.tracked)},
      'fixedOn', ${turnedOn(target.fixed, events.fixed)})
    from ${events}
    where ${moved} and ${events.seriesId} = (source.entry ->> 'seriesId')::uuid)`
  return [
    db.select({ id: events.id }).from(events).where(moved).orderBy(asc(events.id)).for('update'),
    db
      .update(seriesMerges)
      .set({ sources: eachSource(before) })
      .where(and(eq(seriesMerges.id, mergeId), eq(seriesMerges.userId, userId))),
    db
      .update(events)
      .set({
        seriesId: targetId,
        ...heldTo(mergedValues(target)),
        tracked: sql`${events.tracked} or ${target.tracked}`,
        fixed: sql`${events.fixed} or ${target.fixed}`,
      })
      .where(moved),
  ]
}

/** A merge record's `sources` with `added` merged into every entry, in their order. */
function eachSource(added: SQL): SQL<SeriesMergeSource[]> {
  return sql<SeriesMergeSource[]>`(select jsonb_agg(source.entry || ${added} order by source.place)
    from jsonb_array_elements(${seriesMerges.sources}) with ordinality as source (entry, place))`
}

/** Marks every entry of the standing merges into `seriesIds`: sharing was set through the merged series. */
function sharingMark(userId: string, seriesIds: readonly string[], when?: SQL): BatchItem<'pg'> {
  return db
    .update(seriesMerges)
    .set({ sources: eachSource(sql`'{"sharingSet": true}'::jsonb`) })
    .where(
      and(
        eq(seriesMerges.userId, userId),
        isNull(seriesMerges.undoneAt),
        inArray(seriesMerges.targetSeriesId, [...seriesIds]),
        when,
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
  const written = db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.id, seriesId),
        eq(eventSeries.userId, userId),
        sql`${eventSeries}.xmin = pg_current_xact_id()::xid`,
      ),
    )
  return sharingMark(userId, [seriesId], exists(written))
}

/** Whether the merge recorded its events' sharing: one made before that undoes without it. */
export function hasSharingRecord(sources: readonly SeriesMergeSource[]): boolean {
  return sources.some((source) => source.sharingBefore !== undefined)
}

/**
 * Undo's events, still on `targetId`: each the merge moved gets its recorded
 * sharing back. One edited since (its stamp moved on) keeps the stricter of
 * that and what it has now, as whatever it holds was written under that.
 *
 * Tracking and fixed go off where the merge turned them on. An event with a
 * check-in keeps tracking, and keeps fixed only while it is pending and not
 * tracked: the TTL sweep (src/server/actions/event-ttl.ts) deletes a past
 * event that is pending and neither, and its check-in would lose its session
 * (`check_ins.event_id` is set to null). Undo has these events locked, so no
 * check-in can land between this and its end. A merge that recorded no ids
 * turns none off.
 */
export function eventSharingBack(
  userId: string,
  mergeId: string,
  targetId: string,
): BatchItem<'pg'> {
  const before = sql`(select (item.entry ->> 'eventId')::uuid as event_id,
      item.entry ->> 'visibility' as visibility,
      (item.entry ->> 'locationVisible')::boolean as location_visible,
      (item.entry ->> 'descriptionVisible')::boolean as description_visible,
      item.entry -> 'updatedAt' as updated_at,
      coalesce((source.entry -> 'trackedOn') @> (item.entry -> 'eventId'), false) as tracked_on,
      coalesce((source.entry -> 'fixedOn') @> (item.entry -> 'eventId'), false) as fixed_on
    from ${seriesMerges},
      jsonb_array_elements(${seriesMerges.sources}) as source (entry),
      jsonb_array_elements(source.entry -> 'sharingBefore') as item (entry)
    where ${and(eq(seriesMerges.id, mergeId), eq(seriesMerges.userId, userId))}) as before`
  const untouched = sql`to_jsonb(${events.updatedAt}) = before.updated_at`
  const shown = (column: AnyColumn, recorded: SQL): SQL =>
    sql`${recorded} and (${untouched} or ${column})`
  const flag = (column: AnyColumn, turnedOn: SQL, kept: SQL): SQL =>
    sql`${column} and (not ${turnedOn} or (${kept}))`
  // SET reads the row as it was, and a check-in keeps `tracked` as it was too.
  const elseSwept = sql`${hasCheckIn()} and not ${events.tracked} and ${ne(events.status, 'completed')}`
  return db
    .update(events)
    .set({
      visibility: sql`case when ${untouched} then before.visibility else ${stricter(events.visibility, sql`before.visibility`)} end`,
      locationVisible: shown(events.locationVisible, sql`before.location_visible`),
      descriptionVisible: shown(events.descriptionVisible, sql`before.description_visible`),
      tracked: flag(events.tracked, sql`before.tracked_on`, hasCheckIn()),
      fixed: flag(events.fixed, sql`before.fixed_on`, elseSwept),
    })
    .from(before)
    .where(
      and(
        eq(events.userId, userId),
        eq(events.seriesId, targetId),
        sql`${events.id} = before.event_id`,
      ),
    )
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
      .where(and(movedEvents(userId, mergeId), set)),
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
