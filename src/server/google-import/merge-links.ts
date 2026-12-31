import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import {
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
} from '@/db/schema'
import { LISTED_ETAG, MERGED_ETAG } from '@/lib/google-import'
import { eachSource } from '@/server/core/series-merge-sharing'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'

// Taking a series off the Google Calendar import when a merge takes it in, and
// putting it back on Undo (cybond-specs#90). A PLAIN module, never 'use server'
// and never client-reachable: it takes the caller's `userId` as an argument.
// Only our own rows are written, never anything in Google. Every batch these
// statements go in starts with `lockPerson`, as the sync's does. Model:
// docs/agents/google-import.md.

/** A merged source's own `series` link. */
const masters = alias(googleEventLinks, 'merged_masters')

/** A link of the series whose id `seriesId` gives: its own, a child of it, or one naming its event. */
function linkOf(seriesId: SQL): SQL {
  const master = db
    .select({ one: sql`1` })
    .from(masters)
    .where(
      and(
        eq(masters.userId, googleEventLinks.userId),
        eq(masters.calendarId, googleEventLinks.calendarId),
        eq(masters.kind, 'series'),
        eq(masters.seriesId, seriesId),
        sql`${masters.googleEventId} in (${googleEventLinks.googleEventId}, ${googleEventLinks.recurringEventId})`,
      ),
    )
  const named = db
    .select({ one: sql`1` })
    .from(events)
    .where(
      and(
        eq(events.id, googleEventLinks.eventId),
        eq(events.userId, googleEventLinks.userId),
        eq(events.seriesId, seriesId),
      ),
    )
  return sql`(exists ${master} or exists ${named})`
}

/** Whether merge `mergeId` moves the event a link names. */
function namesMoved(mergeId: string): SQL {
  const moved = db
    .select({ one: sql`1` })
    .from(seriesMergeEvents)
    .where(
      and(
        eq(seriesMergeEvents.mergeId, mergeId),
        eq(seriesMergeEvents.eventId, googleEventLinks.eventId),
        eq(seriesMergeEvents.kind, 'reparented'),
      ),
    )
  return sql`exists ${moved}`
}

/** The links merge `mergeId` recorded, as rows `kept`. */
function keptLinks(userId: string, mergeId: string): SQL {
  return sql`(select item.* from ${seriesMerges},
      jsonb_array_elements(${seriesMerges.sources}) as source (entry),
      jsonb_to_recordset(coalesce(source.entry -> 'links', '[]'::jsonb)) as item (
        id uuid, state text, etag text, "eventId" uuid, "releasedAt" timestamptz,
        "updatedAt" timestamptz, "movedFromSet" boolean)
    where ${seriesMerges.id} = ${mergeId} and ${seriesMerges.userId} = ${userId}) as kept`
}

/** Lets no run in flight land on what it read before the links changed (`lost-lease`). */
function calendarsOf(userId: string, linkIds: SQL): SQL {
  return and(
    eq(googleImportCalendars.userId, userId),
    sql`${googleImportCalendars.calendarId} in (select link.calendar_id from ${googleEventLinks} as link
      where link.user_id = ${userId} and link.id in (${linkIds}))`,
  )!
}

/**
 * The links of `seriesIds` as one value that changes with any of them, null
 * when they have none: what a merge planned from has to be what it writes over.
 */
export function linksMark(userId: string, seriesIds: readonly string[]): SQL<string | null> {
  const any = or(...seriesIds.map((id) => linkOf(sql`${id}::uuid`)))
  return sql<
    string | null
  >`(select md5(string_agg(concat_ws('/', ${googleEventLinks.id}, ${googleEventLinks.state}, ${googleEventLinks.etag}, ${googleEventLinks.eventId}, ${googleEventLinks.exdates}, ${googleEventLinks.updatedAt}), ',' order by ${googleEventLinks.id}))
    from ${googleEventLinks} where ${and(eq(googleEventLinks.userId, userId), any)})`
}

/**
 * Keeps each held link of merge `mergeId`'s sources as it is, in its source's
 * entry of the merge record (`links`). It goes after the merge recorded the
 * events it moves and before it moves them, while they still say whose they are.
 */
export function keepLinks(userId: string, mergeId: string): BatchItem<'pg'> {
  const own = eq(googleEventLinks.userId, userId)
  const held = inArray(googleEventLinks.state, ['active', 'detached'])
  const startsElsewhere = sql`exists (select 1 from ${events} where ${and(
    eq(events.id, googleEventLinks.eventId),
    eq(events.userId, userId),
    isNull(events.movedFromAt),
    sql`${events.startAt} <> ${googleEventLinks.originalStartAt}`,
  )})`
  const links = sql`coalesce((select jsonb_build_object('links', jsonb_agg(jsonb_build_object(
      'id', ${googleEventLinks.id},
      'kind', ${googleEventLinks.kind},
      'state', ${googleEventLinks.state},
      'etag', ${googleEventLinks.etag},
      'eventId', ${googleEventLinks.eventId},
      'releasedAt', ${googleEventLinks.releasedAt},
      'updatedAt', ${googleEventLinks.updatedAt},
      'movedFromSet', ${namesMoved(mergeId)} and ${startsElsewhere}) order by ${googleEventLinks.id}))
    from ${googleEventLinks}
    where ${and(own, held, linkOf(sql`(source.entry ->> 'seriesId')::uuid`))}
    having count(*) > 0), '{}'::jsonb)`
  return db
    .update(seriesMerges)
    .set({ sources: eachSource(links) })
    .where(and(eq(seriesMerges.id, mergeId), eq(seriesMerges.userId, userId)))
}

/**
 * Takes the links merge `mergeId` kept off the import, after its events moved.
 * In order: where an override's event began is written on the event, so it still
 * counts as moved from its own day; the links are detached with `MERGED_ETAG`,
 * one whose event moved letting go of it, since the event is then the person's
 * own; and the runs in flight on their calendars are called off.
 */
export function takeOffImport(userId: string, mergeId: string): BatchItem<'pg'>[] {
  const own = eq(googleEventLinks.userId, userId)
  const kept = keptLinks(userId, mergeId)
  return [
    db
      .update(events)
      .set({ movedFromAt: sql`link.original_start_at` })
      .from(sql`${kept} join ${googleEventLinks} as link on link.id = kept.id`)
      .where(
        and(
          eq(events.userId, userId),
          sql`kept."movedFromSet" and ${events.id} = kept."eventId" and link.user_id = ${userId}`,
        ),
      ),
    db
      .update(googleEventLinks)
      .set({
        state: 'detached',
        etag: MERGED_ETAG,
        releasedAt: null,
        eventId: sql`case when ${namesMoved(mergeId)} then null else ${googleEventLinks.eventId} end`,
        updatedAt: sql`now()`,
      })
      .where(and(own, sql`${googleEventLinks.id} in (select kept.id from ${kept})`)),
    db
      .update(googleImportCalendars)
      .set({ syncLockedUntil: null })
      .where(calendarsOf(userId, sql`select kept.id from ${kept}`)),
  ]
}

/**
 * Links each session a series that is being deleted leaves behind to the day of
 * its Google master it stands for: `left` selects them on `events`. The merge
 * took them out of that master's series and only lists them, and its record goes
 * with the series, so without this a Restore, which imports the master again,
 * would make each of them a second time. A detached `instance` link is what an
 * adoption leaves too (#898): the row is the person's own, wherever they moved
 * it, and holds its day. A link the import had for the session takes it back,
 * detached. Neither carries `MERGED_ETAG`, so Restore leaves both. Run it while
 * the merge records are still there.
 */
export function keepListedDays(userId: string, left: SQL): BatchItem<'pg'> {
  const day = sql`(coalesce(${events.movedFromAt}, ${events.startAt}) - make_interval(mins => source.import_offset_min))`
  const suffix = sql`to_char(${day} at time zone 'UTC', case when ${events.allDay} then 'YYYYMMDD' else 'YYYYMMDD"T"HH24MISS"Z"' end)`
  return db.execute(sql`
    insert into ${googleEventLinks} as standing (user_id, calendar_id, google_event_id, recurring_event_id,
      original_start_at, kind, event_id, etag, state, ical_uid)
    select distinct on (${events.id}) master.user_id, master.calendar_id,
      master.google_event_id || '_' || ${suffix}, master.google_event_id, ${day},
      'instance', ${events.id}, ${LISTED_ETAG}, 'detached', master.ical_uid
    from ${events}
    join ${seriesMergeEvents} as listed on listed.event_id = ${events.id}
    join ${seriesMerges} as made on made.id = listed.merge_id and made.user_id = ${userId}
    join ${eventSeries} as source on source.id = listed.from_series_id and source.user_id = ${userId}
    join ${googleEventLinks} as master on master.series_id = source.id and master.user_id = ${userId}
      and master.kind = 'series' and master.etag = ${MERGED_ETAG}
    where ${events.userId} = ${userId} and ${events.startAt} is not null and ${left}
      and not exists (select 1 from ${googleEventLinks} as named where named.event_id = ${events.id})
    order by ${events.id}, made.id
    on conflict (user_id, calendar_id, google_event_id) do update
      set event_id = excluded.event_id, etag = excluded.etag, state = 'detached', updated_at = now()
      where standing.kind in ('instance', 'override') and standing.event_id is null`)
}

/**
 * Puts the links merge `mergeId` took back as they were, stamps included, and
 * asks for a full list, which also has what Google changed meanwhile. A link
 * whose event the person deleted since stays without one, which the next sync
 * reads as deleted here. In a calendar no longer imported a followed link comes
 * back as one kept by a disconnect: known, not followed. Last, where the merge
 * wrote where an event began, that goes again.
 */
export function backOnImport(userId: string, mergeId: string): BatchItem<'pg'>[] {
  const kept = keptLinks(userId, mergeId)
  const imported = sql`exists (select 1 from ${googleImportCalendars} where ${and(
    eq(googleImportCalendars.userId, userId),
    eq(googleImportCalendars.calendarId, googleEventLinks.calendarId),
    eq(googleImportCalendars.selected, true),
  )})`
  return [
    db
      .update(googleEventLinks)
      .set({
        state: sql`case when kept.state = 'active' and not ${imported} then 'detached' else kept.state end`,
        etag: sql`kept.etag`,
        eventId: sql`(select ${events.id} from ${events} where ${events.id} = kept."eventId" and ${events.userId} = ${userId})`,
        releasedAt: sql`kept."releasedAt"`,
        updatedAt: sql`kept."updatedAt"`,
      })
      .from(kept)
      .where(
        and(
          eq(googleEventLinks.userId, userId),
          eq(googleEventLinks.etag, MERGED_ETAG),
          sql`${googleEventLinks.id} = kept.id`,
        ),
      ),
    db
      .update(events)
      .set({ movedFromAt: null })
      .from(kept)
      .where(
        and(eq(events.userId, userId), sql`kept."movedFromSet" and ${events.id} = kept."eventId"`),
      ),
    db
      .update(googleImportCalendars)
      .set({ syncToken: null, syncLockedUntil: null })
      .where(calendarsOf(userId, sql`select kept.id from ${kept}`)),
  ]
}

/** Which of `seriesIds` Google's import still writes: an `active` link of their own names them. */
export async function followedSeries(
  userId: string,
  seriesIds: readonly string[],
): Promise<Set<string>> {
  const rows = await db
    .select({ id: eventSeries.id })
    .from(googleEventLinks)
    .innerJoin(
      eventSeries,
      and(
        eq(eventSeries.id, googleEventLinks.seriesId),
        eq(eventSeries.userId, googleEventLinks.userId),
      ),
    )
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        eq(googleEventLinks.kind, 'series'),
        eq(googleEventLinks.state, 'active'),
        inArray(googleEventLinks.seriesId, [...seriesIds]),
      ),
    )
  return new Set(rows.map((row) => row.id))
}

/** The records of the merged series that merge `mergeId` took in. */
function takenIn(userId: string, mergeId: string): SQL {
  return sql`${seriesMerges.userId} = ${userId} and ${seriesMerges.targetCreated} and ${seriesMerges.targetSeriesId} in (
    select (source.entry ->> 'seriesId')::uuid
    from ${seriesMerges} as made, jsonb_array_elements(made.sources) as source (entry)
    where made.id = ${mergeId} and made.user_id = ${userId})`
}

/**
 * Marks the merged series that merge `mergeId` takes in. Deleting its series
 * deletes its record as well, and the mark is then what tells a merged series
 * that went with it from one that stands (`standingSources`).
 */
export function markTakenIn(userId: string, mergeId: string): BatchItem<'pg'> {
  return db
    .update(seriesMerges)
    .set({ sources: eachSource(sql`jsonb_build_object('takenInBy', ${mergeId}::text)`) })
    .where(takenIn(userId, mergeId))
}

/** Undo of merge `mergeId`: the merged series it took in stand again. */
export function unmarkTakenIn(userId: string, mergeId: string): BatchItem<'pg'> {
  return db
    .update(seriesMerges)
    .set({ sources: eachSource(sql`'{"takenInBy": null}'::jsonb`) })
    .where(takenIn(userId, mergeId))
}

/**
 * The person's series whose merge stands: each is in a merged series, that one
 * maybe in another, and so on up to one in none. That last one is gone when
 * deleting the series it went into left it behind, ended.
 */
export function standingSources(userId: string, now: Date): SQL {
  return sql`(with recursive chain (id, top) as (
      select id, merged_into_id from ${eventSeries}
      where user_id = ${userId} and merged_into_id is not null
      union
      select chain.id, up.merged_into_id from chain
      join ${eventSeries} as up on up.id = chain.top and up.user_id = ${userId}
      where up.merged_into_id is not null)
    select chain.id from chain
    join ${eventSeries} as top on top.id = chain.top and top.user_id = ${userId}
    where top.merged_into_id is null and not (
      coalesce(top.until <= ${now.toISOString()}::timestamptz, false) and exists (
        select 1 from ${seriesMerges} as made
        where made.target_series_id = top.id and made.user_id = ${userId}
          and made.target_created and made.undone_at is null
          and made.sources -> 0 ->> 'takenInBy' is not null)))`
}

/**
 * The rows (`event_id`, `series_id`) that count as imported through a standing
 * merge: each merged series that holds, at any depth, a source the import had
 * links for, the sessions its merge moved or that it lists, and each occurrence
 * a source's link named.
 */
export function mergedImportRows(userId: string): SQL {
  return sql`(with recursive record (source, target, links) as (
      select (source.entry ->> 'seriesId')::uuid, made.target_series_id, source.entry -> 'links'
      from ${seriesMerges} as made, jsonb_array_elements(made.sources) as source (entry)
      where made.user_id = ${userId} and made.target_created and made.undone_at is null
    ), held (target) as (
      select target from record where jsonb_array_length(links) > 0
      union
      select record.target from record join held on record.source = held.target
    )
    select null::uuid as event_id, target as series_id from held
    union
    select listed.event_id, null from held
    join ${seriesMerges} as made on made.target_series_id = held.target
      and made.user_id = ${userId} and made.undone_at is null
    join ${seriesMergeEvents} as listed on listed.merge_id = made.id
    union
    select (link.entry ->> 'eventId')::uuid, null
    from record, jsonb_array_elements(record.links) as link (entry)
    where link.entry ->> 'eventId' is not null)`
}

// "This and following" in Google ends a series and gives its later part a new
// id: the first one with `_R<date or instant>` added, and a cut of a later part
// may add another. Only Google writes an event's id. An iCalUID comes from
// whoever sent the event and may end the same way, so it names no part.
const LATER_PART = '(_R[0-9]{8}(T[0-9]{6}Z?)?)+$'
const LATER_PART_AT = new RegExp(LATER_PART)

interface SeriesPart {
  /** The id the parts of one series in Google share. */
  readonly base: string
  /** When this part begins, as Google writes it; empty for the first part. */
  readonly from: string
}

function partOf(id: string): SeriesPart {
  const [suffix = ''] = LATER_PART_AT.exec(id) ?? []
  return { base: id.replace(LATER_PART_AT, ''), from: suffix.slice(suffix.lastIndexOf('R') + 1) }
}

/** The id of the later part `item` is, or is an instance of; null for any other item. */
function laterPartId(item: GoogleEvent): string | null {
  const id = item.recurringEventId ?? item.id
  return id && LATER_PART_AT.test(id) ? id : null
}

/**
 * `items` without the later parts of a series a merge took in, and their
 * instances: "this and following" in Google after the merge makes them, and no
 * link names them. A later part goes by the one it was cut from, the linked part
 * that begins last before it; one with a link of its own goes by that link. After
 * Undo the first part's link is the import's again, so the parts come in as well.
 */
export async function withoutMergedParts(
  userId: string,
  items: readonly GoogleEvent[],
): Promise<readonly GoogleEvent[]> {
  const later = items.map(laterPartId).filter((id) => id !== null)
  const bases = [...new Set(later.map((id) => partOf(id).base))]
  if (bases.length === 0) return items
  const links = await db
    .select({ id: googleEventLinks.googleEventId, etag: googleEventLinks.etag })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        isNull(googleEventLinks.recurringEventId),
        inArray(sql`regexp_replace(${googleEventLinks.googleEventId}, ${LATER_PART}, '')`, bases),
      ),
    )
  const parts = links.map(({ id, etag }) => ({ id, ...partOf(id), merged: etag === MERGED_ETAG }))
  const isHeld = (item: GoogleEvent): boolean => {
    const id = laterPartId(item)
    if (id === null || parts.some((part) => part.id === id)) return false
    const { base, from } = partOf(id)
    const earlier = parts.filter((part) => part.base === base && part.from < from)
    const last = earlier.reduce((latest, part) => (part.from > latest ? part.from : latest), '')
    return earlier.some((part) => part.merged && part.from === last)
  }
  return items.filter((item) => !isHeld(item))
}
