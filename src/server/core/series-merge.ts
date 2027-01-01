import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import {
  and,
  count,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  max,
  min,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias, type PgColumn } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  goalSeriesLinks,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { logger } from '@/lib/logger'
import { NOT_FOUND } from '@/lib/refusals'
import { storedBlockShares } from '@/lib/schemas/detail-blocks'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { DEFAULT_TIME_ZONE, localWeekday, zonedWallClock } from '@/lib/series-generation'
import {
  MAX_MERGE_SOURCES,
  MIN_MERGE_SOURCES,
  SHARING_FIELDS,
  inWeekOrder,
  isFinished,
  mergedSharing,
  mergedSlotFor,
  mergedTargetMatches,
  mergeMark,
  mergeNotices,
  mergeParts,
  mergeRefusals,
  planMergeUndo,
  planSeriesMerge,
  suggestedMergeName,
  zoneOf,
  type MergeDay,
  type MergedSlot,
  type MergedSharing,
  type SeriesMergePlan,
} from '@/lib/series-merge'
import {
  holdLateSlots,
  markEdited,
  startsBesideMoved,
  type LateSlot,
  type MadeSession,
} from '@/lib/series-merge-late'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import { nextSlotNumber, ruleWeekdays } from '@/lib/series-slots'
import { heldBeside, type SharedByStart, type SharedParts } from '@/lib/sharing-strictness'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import { planningReads, planSeriesGeneration } from '@/server/generation'
import { googleLinkedSeries } from '@/server/google-import/links'
import {
  backOnImport,
  keepLinks,
  linksMark,
  takeOffImport,
} from '@/server/google-import/merge-links'
import { lockPerson } from '@/server/person-lock'
import { guardSelect, isGuardRefusal, isStaleBatch } from '@/server/core/batch-guard'
import {
  addedEventsHeld,
  eventSharingBack,
  hasSharingRecord,
  madeEventsHeld,
  moveWithSharing,
  recordedEvents,
  sourceSharingKept,
} from '@/server/core/series-merge-sharing'
import { addRecordsOf } from '@/server/queries/added-events'
import { SERIES_STAMP } from '@/server/series-stamp'
import { zoneClock, type ZoneClock } from '@/server/zone-clock'

// Merging series (cybond-specs#57, slice 2, docs/agents/series-and-habits.md):
// the preview, the merge and its Undo. A PLAIN module, never 'use server' and
// never client-reachable: every function takes the caller's `userId` as an
// argument, so it must only be called with an id already derived from a
// verified identity (`auth()` in src/server/actions/series-merge.ts). Every
// statement binds `user_id = userId`. The plan itself is pure
// (src/lib/series-merge.ts). tests/unit/server-core-boundary.test.ts
// enforces the boundary. There is no MCP or Cy tool for it.

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type MergeEventInsert = (typeof seriesMergeEvents)['$inferInsert']

/** A planned row's window is exclusive at its end; the mark is inclusive. */
const INCLUSIVE_END_MS = 1

/** The merge's guard: the sources changed (or were merged) since they were read. */
const MERGE_STALE_MARKER = 'series_merge_stale'
/** Undo's guard: the merge was undone, or its series or their events changed, since it was read. */
const UNDO_STALE_MARKER = 'series_merge_undo_stale'

export const SERIES_MERGE_STALE = 'These series changed since you looked. Try the merge again.'
export const SERIES_MERGE_UNDO_CLOSED =
  'This merge can no longer be undone: the merged series was changed since.'
/** A change of its time, length or days made the merged series' sessions again. */
export const SERIES_MERGE_UNDO_REBUILT =
  'This merge can no longer be undone: a change to the merged series replaced its sessions.'
/** Undo's guard refused: something it read changed before its batch, so a retry reads again. */
export const SERIES_MERGE_UNDO_MOVED = 'This merge changed while undoing. Try again.'

const seriesIdsSchema = z
  .array(z.uuid())
  .min(MIN_MERGE_SOURCES)
  .max(MAX_MERGE_SOURCES)
  .refine((ids) => new Set(ids).size === ids.length, 'Each series once')
const previewSchema = z.strictObject({ seriesIds: seriesIdsSchema })
const mergeSchema = z.strictObject({
  seriesIds: seriesIdsSchema,
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
})
const undoSchema = z.strictObject({ mergeId: z.uuid() })

interface Failure {
  readonly error: unknown
}

/** What the merge dialog shows before the person confirms. */
export interface SeriesMergePreview {
  /** The suggested name: the titles' common start. */
  readonly name: string
  /** The source whose time, length, colour, place and reminder the merge keeps. */
  readonly baseTitle: string
  readonly days: readonly MergeDay[]
  /** Who sees the merged series' events: the strictest source's sharing. */
  readonly sharing: MergedSharing
  /** The sources' untouched upcoming events, which move to the merged series. */
  readonly moving: number
  /** How many of those are fixed: the person confirms their move in the preview. */
  readonly fixedMoving: number
  /** What to know before confirming (`mergeNotices`); none of it refuses the merge. */
  readonly notices: readonly string[]
  /** Why the merge is refused; empty when it is not. */
  readonly refusals: readonly string[]
}

interface SeriesMergePreviewed {
  readonly data: SeriesMergePreview
}
/** The merged series and the merge record that can undo it. */
interface SeriesMerged {
  readonly seriesId: string
  readonly mergeId: string
}
interface SeriesMergeDone {
  readonly data: SeriesMerged
}
/** The sources the undo restored. */
interface SeriesMergeUndone {
  readonly seriesIds: string[]
}
interface SeriesMergeUndoDone {
  readonly data: SeriesMergeUndone
}

export type SeriesMergePreviewResult = SeriesMergePreviewed | Failure
export type SeriesMergeResult = SeriesMergeDone | Failure
export type SeriesMergeUndoResult = SeriesMergeUndoDone | Failure

/** A value bound and cast as its column stores it. */
function bound(value: unknown, column: PgColumn): SQL {
  return sql`${sql.param(value, column)}::${sql.raw(column.getSQLType())}`
}

/** `column` holds `value` to the millisecond, which is all a `Date` read back carries. */
function sameMillisecond(column: PgColumn, value: Date | null): SQL {
  return sql`date_trunc('milliseconds', ${column}) is not distinct from ${bound(value, column)}`
}

/** A second name for the events table, for the fingerprint's own scan inside a read of it. */
const fingerprinted = alias(events, 'fingerprinted')
/** Joins a fingerprinted event's parts, and the events in one fingerprint. */
const PART_SEPARATOR = '|'
const EVENT_SEPARATOR = ','

/**
 * What Undo plans from, of the merged series' events, as one value: each
 * event's id, status, slot, start (in epoch milliseconds, so the session's time
 * zone does not matter), stamp, sharing and whether a check-in names it, in id
 * order, hashed; null when it has none. Read in the same statement as the
 * events Undo plans with, and compared again in its guard, so a write to any
 * of them in between (one completed, checked in, edited, moved, added or
 * deleted) refuses the batch.
 */
function undoFingerprint(userId: string, targetId: string): SQL<string | null> {
  const parts = sql`concat_ws(${PART_SEPARATOR}, ${fingerprinted.id}, ${fingerprinted.status}, ${fingerprinted.seriesSlot}, coalesce((extract(epoch from ${fingerprinted.startAt}) * 1000)::bigint::text, ${''}), extract(epoch from ${fingerprinted.updatedAt}), ${fingerprinted.visibility}, ${fingerprinted.locationVisible}, ${fingerprinted.descriptionVisible}, ${exists(
    db.select({ id: checkIns.id }).from(checkIns).where(eq(checkIns.eventId, fingerprinted.id)),
  )})`
  // Nested, so the select list keeps the column's table name: `id` alone would be ambiguous.
  const byId = sql`${fingerprinted.id}`
  // Drizzle puts the subquery in brackets.
  return sql<string | null>`${db
    .select({ fingerprint: sql`md5(string_agg(${parts}, ${EVENT_SEPARATOR} order by ${byId}))` })
    .from(fingerprinted)
    .where(and(eq(fingerprinted.userId, userId), eq(fingerprinted.seriesId, targetId)))}`
}

/** The caller's series named by `ids`, or null when any is missing or someone else's. */
async function readSources(userId: string, ids: readonly string[]): Promise<SeriesRow[] | null> {
  const rows = await db
    .select()
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, [...ids])))
  return rows.length === ids.length ? inWeekOrder(rows) : null
}

/**
 * The sources' events a merge moves: upcoming, still pending and with no
 * check-in. Past, done and checked-in ones keep their series and roll up
 * through `merged_into_id`.
 */
function movable(userId: string, sourceIds: readonly string[], now: Date): SQL {
  return and(
    eq(events.userId, userId),
    inArray(events.seriesId, [...sourceIds]),
    eq(events.status, 'pending'),
    gt(events.startAt, now),
    noCheckIn(),
  )!
}

/**
 * What merging `userId`'s series `seriesIds` would do, and what refuses it:
 * the suggested name, the merged week, how many upcoming events (and how many
 * fixed ones) move, and what to know first. Writes nothing.
 */
export async function previewSeriesMergeFor(
  userId: string,
  input: unknown,
): Promise<SeriesMergePreviewResult> {
  const parsed = previewSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const sources = await readSources(userId, parsed.data.seriesIds)
  if (sources === null) return { error: NOT_FOUND }

  const now = new Date()
  const sourceIds = sources.map((row) => row.id)
  const [[counted], google] = await Promise.all([
    db
      .select({
        moving: count(),
        fixedMoving: sql<number>`count(*) filter (where ${events.fixed})`.mapWith(Number),
      })
      .from(events)
      .where(movable(userId, sourceIds, now)),
    googleLinkedSeries(userId, sourceIds),
  ])
  const name = suggestedMergeName(sources.map((row) => row.title))
  const { days, sharing, baseId } = planSeriesMerge(sources, name, { at: now })
  return {
    data: {
      name,
      baseTitle: sources.find((row) => row.id === baseId)!.title,
      days,
      sharing,
      moving: counted!.moving,
      fixedMoving: counted!.fixedMoving,
      notices: mergeNotices(sources, { at: now, google }),
      refusals: mergeRefusals(sources, now),
    },
  }
}

interface NumberedPlan extends SeriesMergePlan {
  /** The latest upcoming session of the sources that lend it their rule: its end is not before it. */
  readonly lastPlanned: Date | null
}

/**
 * The plan of merging `userId`'s `sources`. When it needs extra times
 * (cybond-specs#58) they are numbered above every number the sources' events
 * have, so an event of a time since removed keeps its number on the merged
 * series and never passes for one of the new times. The sessions of a source
 * kept aside are not the merged series' own, so they do not move its end, but
 * where no source is on set weekdays.
 */
async function numberedPlan(
  userId: string,
  sources: readonly SeriesRow[],
  title: string,
  at: Date,
): Promise<NumberedPlan> {
  const ids = sources.map((source) => source.id)
  const { joined } = mergeParts(sources, at)
  const weekly = joined.some((row) => ruleWeekdays(row).length > 0)
  const lending = weekly ? joined.map((row) => row.id) : ids
  const [read] = await db
    .select({
      highest: max(events.seriesSlot),
      // Cast: a filtered max is a plain expression, which Drizzle does not map to a date.
      lastPlanned:
        sql<Date | null>`max(${events.startAt}) filter (where ${movable(userId, lending, at)})`.mapWith(
          events.startAt,
        ),
    })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.seriesId, ids)))
  // Non-null: an aggregate read returns one row.
  const { highest, lastPlanned } = read!
  const firstSlot = nextSlotNumber([highest ?? BASE_SLOT])
  return { ...planSeriesMerge(sources, title, { at, firstSlot, lastPlanned }), lastPlanned }
}

/** An event's weekday on `clock`, in SQL. */
function weekdayIn(clock: ZoneClock): SQL {
  return sql`extract(dow from ${clock(events.startAt)})::int`
}

/**
 * The merged series' number for each moved event, as `mergedSlotFor` gives it:
 * the number its source's time has there, unless on that weekday it is the
 * merged series' own.
 */
function movedSlot(slots: readonly MergedSlot[], clock: ZoneClock): SQL {
  const cases = slots.map(({ sourceId, ownSlot, slot, baseDays }) => {
    const here = and(
      eq(events.seriesId, sourceId),
      eq(events.seriesSlot, ownSlot),
      ...baseDays.map((weekday) => sql`${weekdayIn(clock)} <> ${weekday}`),
    )
    return sql`when ${here} then ${bound(slot, events.seriesSlot)}`
  })
  return sql`case ${sql.join(cases, sql` `)} else ${events.seriesSlot} end`
}

/** The number each event moved back to `sourceId` had there: `movedSlot`, undone. */
function ownSlotOf(slots: readonly MergedSlot[], sourceId: string): SQL | null {
  const own = slots.filter((entry) => entry.sourceId === sourceId)
  if (own.length === 0) return null
  const cases = own.map(
    ({ ownSlot, slot }) =>
      sql`when ${eq(events.seriesSlot, slot)} then ${bound(ownSlot, events.seriesSlot)}`,
  )
  return sql`case ${sql.join(cases, sql` `)} else ${events.seriesSlot} end`
}

interface CatchUp {
  readonly rows: (EventInsert & { readonly id: string })[]
  readonly records: MergeEventInsert[]
  readonly generatedThrough: Date
}

/** The rows a merge writes, by id. */
interface MergeIds {
  readonly targetId: string
  readonly mergeId: string
}

/**
 * The occurrences a source generated behind the others has not made yet, up
 * to the furthest source's mark, written onto the merged series so every day
 * of it stands generated through one mark, with its sharing. Each is
 * recorded as `inserted`, for Undo, and holds the merged series' number for
 * its time. A source's own links say which days stay empty, and a session whose
 * sharing was chosen keeps it where it is stricter (`planningReads`). One that
 * ends sooner runs on to the merged series' end, as its days do from then on.
 * None is made of a source kept aside. When every source is finished, the mark
 * is the merged series' end, so nothing is made after it either.
 */
async function catchUp(
  userId: string,
  sources: readonly SeriesRow[],
  now: Date,
  { targetId, mergeId }: MergeIds,
  { target, slots, sharing, aside }: SeriesMergePlan,
): Promise<CatchUp> {
  const mark = mergeMark(sources, now)
  const spent = sources.every((row) => isFinished(row, now))
  const generatedThrough = spent ? new Date(Math.max(Number(mark), Number(target.until))) : mark
  const joined = spent ? [] : sources.filter((row) => !aside.has(row.id))
  const reach = { from: now, to: new Date(mark.getTime() + INCLUSIVE_END_MS) }
  const readOf = await planningReads(userId, joined, reach, now)
  const plans = await Promise.all(
    joined.map((row) =>
      planSeriesGeneration({ ...row, until: target.until }, now, reach, readOf(row).options),
    ),
  )
  const rows: CatchUp['rows'] = []
  const records: MergeEventInsert[] = []
  plans.forEach((plan, index) => {
    const shared = plan.rows.map((row) => {
      // Non-null: a planned row always has its sharing.
      const own = {
        visibility: row.visibility!,
        locationVisible: row.locationVisible!,
        descriptionVisible: row.descriptionVisible!,
      }
      const { visibility, locationVisible, descriptionVisible } = mergedSharing([sharing, own])
      return { ...row, visibility, locationVisible, descriptionVisible }
    })
    for (const row of heldBeside(shared, plan.beside)) {
      const id = randomUUID()
      const source = joined[index]!
      // Non-null: a planned row always has its start and its slot.
      const clock = zonedWallClock(zoneOf(source), row.startAt!)
      const seriesSlot = mergedSlotFor(slots, {
        sourceId: source.id,
        slot: row.seriesSlot!,
        weekday: localWeekday(clock.year, clock.month, clock.day),
      })
      rows.push({ ...row, id, seriesId: targetId, seriesSlot })
      records.push({ mergeId, eventId: id, fromSeriesId: source.id, kind: 'inserted' })
    }
  })
  return { rows, records, generatedThrough }
}

/** What `listKept` writes under, and for which sources. */
interface KeptList extends MergeIds {
  readonly listId: string
  readonly asideIds: readonly string[]
  readonly now: Date
}

/**
 * Lists the sessions of the sources kept aside (`mergeParts`) under the merged
 * series, as "Add to series" lists an event (cybond-specs#90): one add record
 * `listId`, with an event record for each that merge `mergeId` recorded of
 * them. They leave their source and are no session of the merged series, so
 * nothing its rule does replaces them.
 */
function listKept(
  userId: string,
  { targetId, mergeId, listId, asideIds, now }: KeptList,
): BatchItem<'pg'>[] {
  return [
    db.insert(seriesMerges).values({
      id: listId,
      userId,
      targetSeriesId: targetId,
      targetCreated: false,
      sources: [{ seriesId: targetId, untilBefore: null, updatedAtBefore: now.toISOString() }],
      mergedAt: now,
    }),
    db.insert(seriesMergeEvents).select(
      db
        .select({
          mergeId: sql<string>`${listId}::uuid`.as('merge_id'),
          eventId: seriesMergeEvents.eventId,
          fromSeriesId: sql<null>`null::uuid`.as('from_series_id'),
          kind: seriesMergeEvents.kind,
        })
        .from(seriesMergeEvents)
        .where(
          and(
            eq(seriesMergeEvents.mergeId, mergeId),
            inArray(seriesMergeEvents.fromSeriesId, [...asideIds]),
          ),
        ),
    ),
  ]
}

/** The list a merge put its kept sources' sessions in (`listKept`), if it kept any. */
function keptList({ sources }: MergeRow): string | null {
  return sources.find(({ listedBy }) => listedBy !== undefined)?.listedBy ?? null
}

/** `userId`'s events still listed by `listId`: one taken out since, or in a series now, is not. */
function stillListed(userId: string, listId: string): SQL {
  return and(recordedEvents(userId, listId), isNull(events.seriesId))!
}

/**
 * Undo's sessions of the sources kept aside: each still listed goes back to its
 * source with its check-ins, whatever happened to it since, and the list goes.
 */
function keptBack(userId: string, merge: MergeRow, listId: string): BatchItem<'pg'>[] {
  const own = and(eq(seriesMergeEvents.mergeId, merge.id), eq(seriesMergeEvents.eventId, events.id))
  return [
    db
      .update(events)
      .set({ seriesId: sql`${seriesMergeEvents.fromSeriesId}` })
      .from(seriesMergeEvents)
      .where(and(stillListed(userId, listId), own)),
    db
      .update(checkIns)
      .set({ seriesId: sql`${events.seriesId}` })
      .from(events)
      .where(
        and(
          eq(checkIns.userId, userId),
          isNull(checkIns.seriesId),
          eq(events.id, checkIns.eventId),
          recordedEvents(userId, listId),
        ),
      ),
    db
      .delete(seriesMerges)
      .where(
        and(
          eq(seriesMerges.id, listId),
          eq(seriesMerges.userId, userId),
          eq(seriesMerges.targetCreated, false),
        ),
      ),
  ]
}

/**
 * Merges `userId`'s series `seriesIds` into a new series named `title`: each
 * source's days become that weekday of it, and an extra time of it where two
 * share one (`planSeriesMerge`). The sources end now, point at it
 * (`merged_into_id`) and stop generating; their untouched upcoming events
 * move to it; their past, done and checked-in events stay and roll up.
 *
 * ONE `db.batch`, which neon-http sends as one transaction, so the merge
 * applies fully or not at all, and a retry starts from the sources as they
 * were. In order:
 *   1. the merged series, marked generated through the furthest source's mark;
 *   2. the guard: the sources end and point at it, only where each is still
 *      unmerged with the `updated_at` and mark read here, or the batch is
 *      refused (a sweep or an edit in between would otherwise double rows);
 *   3. the merge record, holding each source's end and stamp before;
 *   4. one record per untouched upcoming event of the sources,
 *      those of a source kept aside listed under the merged series instead
 *      (`listKept`), then
 *   5. those events moved onto the merged series by those records, each with
 *      the merged series' number for its time, taking its sharing where it is
 *      stricter than their own, which the merge record keeps for Undo
 *      (`moveWithSharing`);
 *   6. the upcoming events added to a source looser than the merged series held
 *      to it (`addedEventsHeld`): they stay listed under their source and are
 *      read through it;
 *   7. the catch-up rows (`catchUp`) and their records;
 *   8. the sources' goal links copied onto the merged series.
 */
export async function mergeSeriesFor(userId: string, input: unknown): Promise<SeriesMergeResult> {
  const parsed = mergeSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const sources = await readSources(userId, parsed.data.seriesIds)
  if (sources === null) return { error: NOT_FOUND }

  const now = new Date()
  const refusals = mergeRefusals(sources, now)
  if (refusals.length > 0) return { error: refusals.join(' ') }

  const plan = await numberedPlan(userId, sources, parsed.data.title, now)
  const { target, slots, sharing } = plan
  const sourceIds = sources.map((row) => row.id)
  const targetId = randomUUID()
  const mergeId = randomUUID()
  const listId = randomUUID()
  const asideIds = [...plan.aside]
  // Before what is planned from the links, so a change in between is seen below.
  const mark = linksMark(userId, sourceIds)
  const [linked] = await db.select({ mark }).from(users).where(eq(users.id, userId))
  const caughtUp = await catchUp(userId, sources, now, { targetId, mergeId }, plan)

  const ended = db.$with('ended').as(
    db
      .update(eventSeries)
      .set({
        mergedIntoId: targetId,
        // One that ended earlier keeps its own end.
        until: sql`least(${eventSeries.until}, ${bound(now, eventSeries.until)})`,
        updatedAt: SERIES_STAMP,
      })
      .where(
        and(
          eq(eventSeries.userId, userId),
          isNull(eventSeries.mergedIntoId),
          or(
            ...sources.map((row) =>
              and(
                eq(eventSeries.id, row.id),
                sameMillisecond(eventSeries.updatedAt, row.updatedAt),
                sameMillisecond(eventSeries.generatedThrough, row.generatedThrough),
              ),
            ),
          ),
        ),
      )
      .returning({ id: eventSeries.id }),
  )

  // The events added to a source go along with it: held to the merged series' sharing too.
  const tightened = sources.filter((row) =>
    SHARING_FIELDS.some((field) => row[field] !== sharing[field]),
  )
  const statements: BatchItem<'pg'>[] = [
    lockPerson(userId),
    db.insert(eventSeries).values({
      ...target,
      id: targetId,
      userId,
      weekdays: target.weekdays && [...target.weekdays],
      dayVariants: [...target.dayVariants],
      slots: [...target.slots],
      generatedThrough: caughtUp.generatedThrough,
      // The import never writes to the merged series. Its text may still be the
      // import's, so its mark goes along, without the days it stood for.
      importFrom: sources.some(({ importFrom }) => importFrom) ? [] : null,
    }),
    db
      .with(ended)
      .select({ matched: guardSelect(MERGE_STALE_MARKER, sql`count(*) = ${sources.length}`) })
      .from(ended),
    db
      .select({
        matched: guardSelect(
          MERGE_STALE_MARKER,
          sql`${mark} is not distinct from ${linked?.mark ?? null}`,
        ),
      })
      .from(users)
      .where(eq(users.id, userId)),
    db.insert(seriesMerges).values({
      id: mergeId,
      userId,
      targetSeriesId: targetId,
      targetCreated: true,
      sources: sources.map((row) => ({
        seriesId: row.id,
        untilBefore: row.until?.toISOString() ?? null,
        updatedAtBefore: row.updatedAt.toISOString(),
        ...(slots.length > 0 && { firstSlot: slots[0]!.slot }),
        ...(plan.lastPlanned !== null && { lastPlanned: plan.lastPlanned.toISOString() }),
        ...(plan.aside.has(row.id) && { listedBy: listId }),
      })),
      mergedAt: now,
    }),
    db.insert(seriesMergeEvents).select(
      db
        .select({
          mergeId: sql<string>`${mergeId}::uuid`.as('merge_id'),
          eventId: events.id,
          fromSeriesId: events.seriesId,
          kind: sql<'reparented'>`'reparented'`.as('kind'),
        })
        .from(events)
        .where(movable(userId, sourceIds, now)),
    ),
    ...(asideIds.length > 0 ? listKept(userId, { targetId, mergeId, listId, asideIds, now }) : []),
    keepLinks(userId, mergeId),
    ...moveWithSharing(
      userId,
      mergeId,
      {
        seriesId:
          asideIds.length > 0
            ? sql`case when ${inArray(events.seriesId, asideIds)} then null else ${targetId}::uuid end`
            : targetId,
        ...(slots.length > 0 && { seriesSlot: movedSlot(slots, zoneClock(zoneOf(target))) }),
      },
      sharing,
    ),
    ...takeOffImport(userId, mergeId),
    ...tightened.flatMap((row) => addedEventsHeld(userId, row.id, sharing, now)),
    db
      .insert(goalSeriesLinks)
      .select(
        db
          .select({
            goalId: goalSeriesLinks.goalId,
            userId: goalSeriesLinks.userId,
            seriesId: sql<string>`${targetId}::uuid`.as('series_id'),
            promptMeasureId: goalSeriesLinks.promptMeasureId,
            createdAt: sql<Date>`now()`.as('created_at'),
          })
          .from(goalSeriesLinks)
          .where(
            and(eq(goalSeriesLinks.userId, userId), inArray(goalSeriesLinks.seriesId, sourceIds)),
          ),
      )
      .onConflictDoNothing(),
  ]
  if (caughtUp.rows.length > 0) {
    statements.push(
      db.insert(events).values(caughtUp.rows),
      db.insert(seriesMergeEvents).values(caughtUp.records),
    )
  }

  try {
    await db.batch(statements as [BatchItem<'pg'>, ...BatchItem<'pg'>[]])
  } catch (error) {
    if (isGuardRefusal(error, MERGE_STALE_MARKER)) return { error: SERIES_MERGE_STALE }
    throw error
  }
  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info({ userId, seriesId: targetId, mergeId, sources: sources.length }, 'Series merged')
  return { data: { seriesId: targetId, mergeId } }
}

type MergeRow = (typeof seriesMerges)['$inferSelect']

/** A row a source's plan holds, with every value generation sets on it. */
interface LateRow extends Omit<EventInsert, keyof LateSlot | 'seriesId' | 'seriesSlot'>, LateSlot {
  readonly seriesId: string
  /** Its number on the source. */
  readonly seriesSlot: number
}

/** The sessions Undo hands back to one source. */
interface HandedBack {
  /** The starts they hold: a moved one's is that of the day it came from. */
  readonly taken: ReadonlySet<number>
  /** What the moved ones share where they stand, for a new session made there. */
  readonly beside: SharedByStart
}

/** A session of the merged series Undo keeps, as `handedBack` reads it. */
interface KeptSession extends Omit<SharedParts, 'details'> {
  readonly id: string
  readonly startAt: Date | null
  readonly movedFromAt: Date | null
  readonly status: string
  readonly checkedIn: boolean
  readonly fixed: boolean
  readonly details: unknown
}

/**
 * What the sessions `ids` of `states` hold on the source they go back to, as a
 * fill reads them (`planFromRows`): a moved one the day it came from and nothing
 * else, but for a Fixed one still to come, which holds where it stands too.
 * One the merge moved shares what it does now or what `sources` recorded,
 * whichever is less: Undo gives it one or the other (`eventSharingBack`).
 */
function handedBack(
  states: readonly KeptSession[],
  ids: readonly string[],
  sources: MergeRow['sources'],
): HandedBack {
  const recorded = sources.flatMap(({ sharingBefore }) => sharingBefore ?? [])
  const taken = new Set<number>()
  const beside = new Map<number, SharedParts[]>()
  for (const row of states) {
    if (row.startAt === null || !ids.includes(row.id)) continue
    const start = row.startAt.getTime()
    if (row.movedFromAt === null) {
      taken.add(start)
      continue
    }
    taken.add(row.movedFromAt.getTime())
    if (row.fixed && row.status === 'pending' && !row.checkedIn) taken.add(start)
    const before = recorded.filter(({ eventId }) => eventId === row.id)
    beside.set(start, [
      ...(beside.get(start) ?? []),
      { ...row, details: storedBlockShares(row.details) },
      ...before.map((sharing) => ({ ...sharing, details: [] })),
    ])
  }
  return { taken, beside }
}

/** What Undo writes of the late sessions: the rows, and the sources they are all of. */
interface LateSessions {
  readonly rows: (EventInsert & { readonly id: string })[]
  readonly sourceIds: ReadonlySet<string>
}

/** What Undo knows of the merged series' sessions beside those it made. */
interface UndoneSessions {
  readonly now: Date
  /** What goes back to each source. */
  readonly back: ReadonlyMap<string, HandedBack>
  /** `startsBesideMoved` for all of them, whichever series they came from. */
  readonly besideMoved: ReadonlySet<number>
}

/**
 * The late sessions Undo makes itself. The merged series' own upcoming rows
 * are deleted and their source generates those days again; a source with one
 * an edited session holds (`holdLateSlots`) gets every session it lacks up to
 * the merged series' mark here instead, and takes that mark, so nothing makes
 * them a second time. Any other source is left to its own generation. A slot is
 * matched with the sessions of its own time: `plan`, the merge's, says which
 * number that time has on the merged series (cybond-specs#58). `back` has what
 * Undo hands back to each source (`handedBack`). A held row counts as edited
 * (its stamps differ), its sharing changed or not, so an Undo of an earlier
 * merge holds it again.
 */
async function lateSessionsOf(
  merge: MergeRow,
  target: SeriesRow,
  { restored: sources, plan: merged }: UndoPlan,
  sessions: readonly MadeSession[],
  { now, back, besideMoved }: UndoneSessions,
): Promise<LateSessions> {
  const none: LateSessions = { rows: [], sourceIds: new Set() }
  const through = target.generatedThrough
  if (through === null) return none
  const made = markEdited(sessions, {
    ...target,
    details: storedBlockShares(target.details),
    dayVariants: target.dayVariants.map(({ weekday, slot, details }) => ({
      weekday,
      ...(slot !== undefined && { slot }),
      ...(details !== undefined && { details: storedBlockShares(details) }),
    })),
  })
  if (!made.some((row) => row.edited)) return none
  const to = new Date(through.getTime() + INCLUSIVE_END_MS)
  // From where the merged series took over, not from now: a session made for a slot since past is
  // at its place. A source's mark can be older than the merge, which made nothing for days gone by.
  const { mergedAt } = merge
  const following = new Set(
    merge.sources
      .filter(({ links }) =>
        links?.some(({ kind, state }) => kind === 'series' && state === 'active'),
      )
      .map(({ seriesId }) => seriesId),
  )
  // The merged series ran none of one kept aside, so it holds none of its late sessions.
  const restored = sources.filter((row) => !merged.aside.has(row.id))
  const window = { from: now, to }
  const readOf = await planningReads(merge.userId, restored, window, now, following)
  const plans = await Promise.all(
    restored.map((row) => {
      const mark = row.generatedThrough
      const from = mark !== null && mark > mergedAt ? mark : mergedAt
      return planSeriesGeneration(row, now, { from, to }, readOf(row).options)
    }),
  )
  const slots = plans.flatMap((plan) => plan.rows as LateRow[])
  const mergedNumber = ({ seriesId, seriesSlot, startAt }: LateRow): number => {
    const { year, month, day } = zonedWallClock(target.timeZone ?? DEFAULT_TIME_ZONE, startAt)
    const weekday = localWeekday(year, month, day)
    return mergedSlotFor(merged.slots, { sourceId: seriesId, slot: seriesSlot, weekday })
  }
  const upcoming = holdLateSlots(slots, made, target.timeZone, mergedNumber, besideMoved).filter(
    ({ slot }) => slot.startAt > now && !back.get(slot.seriesId)?.taken.has(slot.startAt.getTime()),
  )
  const sourceIds = new Set(upcoming.filter(({ held }) => held).map(({ slot }) => slot.seriesId))
  const rows = upcoming
    .filter(({ slot }) => sourceIds.has(slot.seriesId))
    .map(({ slot, held }) => ({
      ...heldBeside([slot], back.get(slot.seriesId)?.beside)[0]!,
      id: randomUUID(),
      ...(held && { createdAt: mergedAt, updatedAt: now }),
    }))
  return { rows, sourceIds }
}

/** A second name for the goal links table, for a subquery on the same table. */
const otherLink = alias(goalSeriesLinks, 'other_link')

/**
 * Undo's goal links: the merged series' links follow the sources back, so a
 * goal linked or unlinked on it since the merge is not lost when it is
 * deleted. A goal no longer linked to it leaves every source; a goal linked
 * to it and to no source goes to each, with its prompt measure. A goal on a
 * source and still on it stays as it was, its measure included. Every row
 * read or written is the caller's own.
 */
function goalLinksBack(
  userId: string,
  targetId: string,
  sourceIds: readonly string[],
): BatchItem<'pg'>[] {
  const lost = db.delete(goalSeriesLinks).where(
    and(
      eq(goalSeriesLinks.userId, userId),
      inArray(goalSeriesLinks.seriesId, [...sourceIds]),
      notExists(
        db
          .select({ goalId: otherLink.goalId })
          .from(otherLink)
          .where(
            and(
              eq(otherLink.userId, userId),
              eq(otherLink.seriesId, targetId),
              eq(otherLink.goalId, goalSeriesLinks.goalId),
            ),
          ),
      ),
    ),
  )
  // ONE statement for every source: a second one would see the first's links.
  const gained = db
    .insert(goalSeriesLinks)
    .select(
      db
        .select({
          goalId: goalSeriesLinks.goalId,
          userId: goalSeriesLinks.userId,
          seriesId: eventSeries.id,
          promptMeasureId: goalSeriesLinks.promptMeasureId,
          createdAt: sql<Date>`now()`.as('created_at'),
        })
        .from(goalSeriesLinks)
        .innerJoin(
          eventSeries,
          and(eq(eventSeries.userId, userId), inArray(eventSeries.id, [...sourceIds])),
        )
        .where(
          and(
            eq(goalSeriesLinks.userId, userId),
            eq(goalSeriesLinks.seriesId, targetId),
            notExists(
              db
                .select({ goalId: otherLink.goalId })
                .from(otherLink)
                .where(
                  and(
                    eq(otherLink.userId, userId),
                    inArray(otherLink.seriesId, [...sourceIds]),
                    eq(otherLink.goalId, goalSeriesLinks.goalId),
                  ),
                ),
            ),
          ),
        ),
    )
    .onConflictDoNothing()
  return [lost, gained]
}

/** What Undo restores: the sources as they were, and the plan of their merge. */
interface UndoPlan {
  readonly restored: readonly SeriesRow[]
  readonly plan: SeriesMergePlan
}

/**
 * Whether the merge still stands as made: it created `target`, which was not
 * merged on, and every source is there and still merged into it.
 */
function stillJoined(merge: MergeRow, target: SeriesRow, sources: readonly SeriesRow[]): boolean {
  return (
    merge.targetCreated &&
    target.mergedIntoId === null &&
    sources.length === merge.sources.length &&
    sources.every((row) => row.mergedIntoId === target.id)
  )
}

/**
 * The sources as Undo would restore them, with the plan of their merge, or
 * null when Undo is closed: the merge did not create `target`, it was merged
 * on, a source is gone or was taken out, or `target` was changed since in
 * anything but its name (the plan of the restored sources no longer matches).
 */
function undoPlanOf(
  merge: MergeRow,
  target: SeriesRow,
  sources: readonly SeriesRow[],
): UndoPlan | null {
  if (!stillJoined(merge, target, sources)) return null
  const restored = sources.map((row) => {
    const before = merge.sources.find((source) => source.seriesId === row.id)!
    return {
      ...row,
      until: before.untilBefore === null ? null : new Date(before.untilBefore),
      mergedIntoId: null,
    }
  })
  const [first] = merge.sources
  // Numbered as the merge did; a record from before it kept the number has it on the series.
  const plan = planSeriesMerge(restored, target.title, {
    at: merge.mergedAt,
    firstSlot: first?.firstSlot ?? target.slots[0]?.slot,
    lastPlanned: first?.lastPlanned === undefined ? null : new Date(first.lastPlanned),
    aside: new Set(merge.sources.flatMap((row) => (row.listedBy ? [row.seriesId] : []))),
  })
  return mergedTargetMatches(target, plan.target) ? { restored, plan } : null
}

/**
 * Whether a session on the merged series that the merge has no record of,
 * starting at `startAt`, was made in place of the merge's own: the merge left
 * every session up to its mark recorded, and generation makes only later
 * ones, so an earlier one came from a change that made them again. Undo has
 * nothing to hand back for those, so it is closed.
 */
function madeAgain(merge: MergeRow, { restored }: UndoPlan, startAt: Date | null): boolean {
  return startAt !== null && startAt <= mergeMark(restored, merge.mergedAt)
}

/** The earliest session of each merge's series that the merge has no record of, by merge id. */
async function earliestUnrecorded(
  userId: string,
  mergeIds: readonly string[],
): Promise<Map<string, Date | null>> {
  const rows = await db
    .select({ mergeId: seriesMerges.id, startAt: min(events.startAt) })
    .from(seriesMerges)
    .innerJoin(
      events,
      and(eq(events.userId, userId), eq(events.seriesId, seriesMerges.targetSeriesId)),
    )
    .leftJoin(
      seriesMergeEvents,
      and(eq(seriesMergeEvents.mergeId, seriesMerges.id), eq(seriesMergeEvents.eventId, events.id)),
    )
    .where(
      and(
        eq(seriesMerges.userId, userId),
        inArray(seriesMerges.id, [...mergeIds]),
        isNull(seriesMergeEvents.eventId),
      ),
    )
    .groupBy(seriesMerges.id)
  return new Map(rows.map((row) => [row.mergeId, row.startAt]))
}

/**
 * Of the caller's series among `seriesIds`, those a merge made whose Undo is
 * still open, each with its merge's id: what the Events page offers "Undo
 * merge" on. Three reads at most, each bound to the caller. A series whose
 * Undo a later change closed (edited, or its sessions made again) is added to
 * `closedByChange`, from the same reads, so the page can say why.
 */
export async function undoableMergesFor(
  userId: string,
  seriesIds: readonly string[],
  closedByChange?: Set<string>,
): Promise<Map<string, string>> {
  const undoable = new Map<string, string>()
  if (seriesIds.length === 0) return undoable
  const merges = await db
    .select()
    .from(seriesMerges)
    .where(
      and(
        eq(seriesMerges.userId, userId),
        eq(seriesMerges.targetCreated, true),
        isNull(seriesMerges.undoneAt),
        inArray(seriesMerges.targetSeriesId, [...seriesIds]),
      ),
    )
  if (merges.length === 0) return undoable
  const ids = new Set(
    merges.flatMap((merge) => [
      merge.targetSeriesId,
      ...merge.sources.map((source) => source.seriesId),
    ]),
  )
  const rows = await db
    .select()
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, [...ids])))
  const byId = new Map(rows.map((row) => [row.id, row]))
  const open = merges.flatMap((merge) => {
    const target = byId.get(merge.targetSeriesId)
    const sources = merge.sources.flatMap((source) => byId.get(source.seriesId) ?? [])
    if (target === undefined) return []
    const undo = undoPlanOf(merge, target, sources)
    if (undo !== null) return [{ merge, undo }]
    if (stillJoined(merge, target, sources)) closedByChange?.add(target.id)
    return []
  })
  if (open.length === 0) return undoable
  const earliest = await earliestUnrecorded(
    userId,
    open.map(({ merge }) => merge.id),
  )
  for (const { merge, undo } of open) {
    if (madeAgain(merge, undo, earliest.get(merge.id) ?? null)) {
      closedByChange?.add(merge.targetSeriesId)
    } else {
      undoable.set(merge.targetSeriesId, merge.id)
    }
  }
  return undoable
}

/**
 * Undoes `userId`'s merge `mergeId`: every source stands again exactly as it
 * was (its end restored, `merged_into_id` cleared), takes back the events the
 * merge moved and any the merged series has kept since (done, checked in or
 * past, by the day they fall on), and the merged series is deleted with its
 * own untouched upcoming rows, which the sources generate again.
 *
 * Undo stays open while the merged series stands as the merge wrote it, its
 * name aside (`mergedTargetMatches`): an edit to its days, times, settings or
 * end, a later merge of it, or its delete closes it, so Undo never throws a
 * series-level edit away. A change that made its sessions again closes it for
 * good, even once changed back (`madeAgain`): the ones the merge moved are
 * gone, so Undo could not hand them back. It does delete the untouched
 * upcoming rows (pending, in the future, no check-in) the merged series made
 * itself, at the merge or since; the sources generate those days again, or
 * Undo makes them where one was made stricter by hand (`lateSessionsOf`). An
 * occurrence fixed or edited on its own after the merge is still removed by
 * Undo when it is one of those. One the merge moved over goes back to its
 * source instead, with its edits.
 *
 * Sharing goes back too, never looser than the person last set it: a moved
 * event untouched since has its own again (`eventSharingBack`), a source
 * and its moved events are held to the merged series' only when it was set
 * through that series since (`sourceSharingKept`), and an event the merged
 * series made is held to the source it goes to (`madeEventsHeld`). A merge
 * recorded without its events' sharing undoes without any of these.
 *
 * ONE `db.batch`, so it applies fully or not at all. In order: the merged
 * series' row locked (`for update`), first, as a generation claim and a
 * series edit take it before its events, so an in-flight claim commits
 * before the guard reads and neither deadlocks with Undo; its events locked,
 * in id order, so none changes before the end; the guard (the merge record
 * marked undone, only while it was not and the merged series still has the
 * stamp and the events' fingerprint read here); the moved events' sharing
 * back; the events moved back, each with the number its time has there, those of
 * a source kept aside too (`keptBack`); their check-ins after them; the merged
 * series' untouched upcoming rows deleted;
 * the sources restored, then their sharing where it was set since; the late
 * sessions Undo makes itself; those and the kept events the merged series made
 * held to their source's; the sources' goal links brought in line with the
 * merged series' (`goalLinksBack`); the events added to the merged series
 * listed under the source that lent it its base (`addRecordsOf`); the merged
 * series deleted, which takes the
 * merge record, its event records and its own goal links with it.
 *
 * A refused guard, or a deadlock Postgres breaks by aborting this batch,
 * answers `SERIES_MERGE_UNDO_MOVED`: nothing was written, and a retry reads
 * again. A check-in takes the series first too, and a bulk write locks events
 * in id order as Undo does, so those wait instead. What is left is a write that
 * locks rows as it meets them, such as the expiry sweep (`deleteExpiredEvents`)
 * and the reminder claim.
 */
export async function undoSeriesMergeFor(
  userId: string,
  input: unknown,
): Promise<SeriesMergeUndoResult> {
  const parsed = undoSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const [merge] = await db
    .select()
    .from(seriesMerges)
    .where(
      and(
        eq(seriesMerges.id, parsed.data.mergeId),
        eq(seriesMerges.userId, userId),
        eq(seriesMerges.targetCreated, true),
        isNull(seriesMerges.undoneAt),
      ),
    )
  if (merge === undefined) return { error: NOT_FOUND }

  const sourceIds = merge.sources.map((source) => source.seriesId)
  const [[target], sources] = await Promise.all([
    db
      .select()
      .from(eventSeries)
      .where(and(eq(eventSeries.id, merge.targetSeriesId), eq(eventSeries.userId, userId))),
    db
      .select()
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, sourceIds))),
  ])
  const undo = target === undefined ? null : undoPlanOf(merge, target, sources)
  if (target === undefined || undo === null) return { error: SERIES_MERGE_UNDO_CLOSED }
  const { restored, plan } = undo

  const now = new Date()
  const states = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      movedFromAt: events.movedFromAt,
      status: events.status,
      checkedIn: sql<boolean>`${hasCheckIn()}`,
      seriesSlot: events.seriesSlot,
      kind: seriesMergeEvents.kind,
      fromSeriesId: seriesMergeEvents.fromSeriesId,
      title: events.title,
      description: events.description,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
      edited: sql<boolean>`${events.updatedAt} <> ${events.createdAt}`,
      fingerprint: undoFingerprint(userId, target.id),
      fixed: events.fixed,
      sharingByHand: events.sharingByHand,
      madeBesideMoved: events.madeBesideMoved,
    })
    .from(events)
    .leftJoin(
      seriesMergeEvents,
      and(eq(seriesMergeEvents.mergeId, merge.id), eq(seriesMergeEvents.eventId, events.id)),
    )
    .where(and(eq(events.userId, userId), eq(events.seriesId, target.id)))
  if (states.some((row) => row.kind === null && madeAgain(merge, undo, row.startAt))) {
    return { error: SERIES_MERGE_UNDO_REBUILT }
  }
  const fallback = plan.baseId
  const { moves, deletes } = planMergeUndo(
    states.map((row) => ({
      id: row.id,
      startAt: row.startAt,
      status: row.status,
      checkedIn: row.checkedIn,
      seriesSlot: row.seriesSlot,
      record: row.kind === null ? null : { kind: row.kind, fromSeriesId: row.fromSeriesId },
    })),
    {
      now,
      timeZone: target.timeZone,
      owners: plan.baseOwners,
      slots: plan.slots,
      fallback,
    },
  )

  // The fingerprint every row carries, as read with them; none when there are none.
  const read = states[0]?.fingerprint ?? null
  const onTarget = and(eq(events.userId, userId), eq(events.seriesId, target.id))
  const listId = keptList(merge)
  const inTarget = eq(events.seriesId, target.id)
  const merged = listId === null ? inTarget : or(inTarget, stillListed(userId, listId))
  const claimed = db.$with('claimed').as(
    db
      .update(seriesMerges)
      .set({ undoneAt: now })
      .where(
        and(
          eq(seriesMerges.id, merge.id),
          eq(seriesMerges.userId, userId),
          isNull(seriesMerges.undoneAt),
          exists(
            db
              .select({ id: eventSeries.id })
              .from(eventSeries)
              .where(
                and(
                  eq(eventSeries.id, target.id),
                  eq(eventSeries.userId, userId),
                  isNull(eventSeries.mergedIntoId),
                  sameMillisecond(eventSeries.updatedAt, target.updatedAt),
                  sql`${undoFingerprint(userId, target.id)} is not distinct from ${read}`,
                ),
              ),
          ),
        ),
      )
      .returning({ id: seriesMerges.id }),
  )
  const recorded = hasSharingRecord(merge.sources)
  // The merged series' own events that Undo keeps: every one it moves that the merge did not.
  const reparented = new Set(states.filter((row) => row.kind === 'reparented').map((row) => row.id))
  const kept = [...moves.values()].flat().filter((id) => !reparented.has(id))
  const late = await lateSessionsOf(
    merge,
    target,
    undo,
    states
      .filter((row) => !reparented.has(row.id))
      .map((row) => ({ ...row, details: storedBlockShares(row.details), stricter: false })),
    {
      now,
      back: new Map([...moves].map(([id, ids]) => [id, handedBack(states, ids, merge.sources)])),
      besideMoved: startsBesideMoved(states),
    },
  )
  const held = [...kept, ...late.rows.map((row) => row.id)]
  const statements: BatchItem<'pg'>[] = [
    lockPerson(userId),
    db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, target.id), eq(eventSeries.userId, userId)))
      .for('update'),
    db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.userId, userId), merged))
      .orderBy(events.id)
      .for('update'),
    db
      .with(claimed)
      .select({ matched: guardSelect(UNDO_STALE_MARKER, sql`count(*) = 1`) })
      .from(claimed),
    ...(recorded ? [eventSharingBack(userId, merge.id, merged)] : []),
    ...[...moves].map(([seriesId, ids]) => {
      const seriesSlot = ownSlotOf(plan.slots, seriesId)
      return db
        .update(events)
        .set({ seriesId, ...(seriesSlot !== null && { seriesSlot }) })
        .where(and(onTarget, inArray(events.id, ids)))
    }),
    // Before the adds of the merged series are listed elsewhere: this list is the merge's own.
    ...(listId === null ? [] : keptBack(userId, merge, listId)),
    db
      .update(checkIns)
      .set({ seriesId: sql`${events.seriesId}` })
      .from(events)
      .where(
        and(
          eq(checkIns.userId, userId),
          eq(checkIns.seriesId, target.id),
          eq(events.id, checkIns.eventId),
          eq(events.userId, userId),
        ),
      ),
    db
      .update(checkIns)
      .set({ seriesId: fallback })
      .where(and(eq(checkIns.userId, userId), eq(checkIns.seriesId, target.id))),
    db
      .delete(events)
      .where(and(onTarget, eq(events.status, 'pending'), gt(events.startAt, now), noCheckIn())),
    ...restored.map((row) =>
      db
        .update(eventSeries)
        .set({
          until: row.until,
          mergedIntoId: null,
          updatedAt: SERIES_STAMP,
          ...(late.sourceIds.has(row.id) && { generatedThrough: target.generatedThrough }),
        })
        .where(
          and(
            eq(eventSeries.id, row.id),
            eq(eventSeries.userId, userId),
            eq(eventSeries.mergedIntoId, target.id),
          ),
        ),
    ),
    ...(recorded ? sourceSharingKept(userId, merge.id, sourceIds, plan.sharing) : []),
    ...(late.rows.length > 0 ? [db.insert(events).values(late.rows)] : []),
    ...(recorded && held.length > 0 ? [madeEventsHeld(userId, held)] : []),
    ...backOnImport(userId, merge.id),
    ...goalLinksBack(userId, target.id, sourceIds),
    // Before the delete takes them: the events added to the merged series itself.
    db
      .update(seriesMerges)
      .set({ targetSeriesId: fallback })
      .where(addRecordsOf(sql`(${target.id}::uuid)`, userId)),
    db
      .delete(eventSeries)
      .where(and(eq(eventSeries.id, target.id), eq(eventSeries.userId, userId))),
  ]

  try {
    await db.batch(statements as [BatchItem<'pg'>, ...BatchItem<'pg'>[]])
  } catch (error) {
    if (isStaleBatch(error, UNDO_STALE_MARKER)) return { error: SERIES_MERGE_UNDO_MOVED }
    throw error
  }
  revalidatePath('/calendar')
  revalidatePath('/events')
  logger.info(
    { userId, seriesId: target.id, mergeId: merge.id, removed: deletes.length },
    'Series merge undone',
  )
  return { data: { seriesIds: sourceIds } }
}
