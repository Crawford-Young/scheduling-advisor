import { and, eq, exists, inArray, isNull, like, ne, or, sql, type SQL } from 'drizzle-orm'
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
import { MERGED_ETAG } from '@/lib/google-import'
import { importKey, LATER_PARTS } from '@/lib/import-origin'
import { eachSource } from '@/server/core/series-merge-sharing'
import { seriesFamilyOf } from '@/server/queries/series-family'
import { SERIES_STAMP } from '@/server/series-stamp'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'

// Taking a series off the Google Calendar import when a merge takes it in, and
// putting it back on Undo (cybond-specs#90). A PLAIN module, never 'use server'
// and never client-reachable: it takes the caller's `userId` as an argument.
// Only our own rows are written, never anything in Google. Every batch these
// statements go in starts with `lockPerson`, as the sync's does. Model:
// docs/agents/google-import.md.

/** Whether a merge took this link off the import (`MERGED_ETAG`). */
export function isMergedLink(): SQL {
  return like(googleEventLinks.etag, `${MERGED_ETAG}%`)
}

/** When the series of a merged link had ended before the merge; null when it had no end. */
const endBeforeMerge = sql`case when ${googleEventLinks.etag} like ${`${MERGED_ETAG} %`}
  then split_part(${googleEventLinks.etag}, ' ', 2)::timestamptz end`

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
  return sql`(select item.*, source.entry ->> 'untilBefore' as ended from ${seriesMerges},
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
        etag: sql`concat_ws(' ', ${MERGED_ETAG}::text, kept.ended)`,
        releasedAt: null,
        eventId: sql`case when ${namesMoved(mergeId)} then null else ${googleEventLinks.eventId} end`,
        updatedAt: sql`now()`,
      })
      .from(kept)
      .where(and(own, sql`${googleEventLinks.id} = kept.id`)),
    db
      .update(googleImportCalendars)
      .set({ syncLockedUntil: null })
      .where(calendarsOf(userId, sql`select kept.id from ${kept}`)),
  ]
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
          isMergedLink(),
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

/**
 * The person's series whose merge stands: each is in a merged series, that one
 * maybe in another, and so on up to one in none, which has not ended. Deleting
 * the last one ends it, so its sources stand no longer.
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
    where top.merged_into_id is null
      and not coalesce(top.until <= ${now.toISOString()}::timestamptz, false))`
}

/**
 * Asks for a full list of each calendar a series merged into `seriesId` came
 * from, at any depth, when that one's delete goes through (`series`, the
 * condition its row goes on). What Google split off while the merge stood was
 * left out of a sync (`withoutMergedParts`), and no later change names it again.
 * A run in flight is called off too: it read its changes while the merge stood,
 * and would store its token over this. It goes in the delete's batch before the
 * row does, which ends the merge.
 */
export function listAgain(userId: string, seriesId: string, series: SQL): BatchItem<'pg'> {
  const links = db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        isMergedLink(),
        ne(googleEventLinks.seriesId, seriesId),
        sql`${googleEventLinks.seriesId} in ${seriesFamilyOf([seriesId], userId)}`,
      ),
    )
  return db
    .update(googleImportCalendars)
    .set({ syncToken: null, syncLockedUntil: null })
    .where(
      and(
        calendarsOf(userId, sql`${links}`),
        exists(db.select({ id: eventSeries.id }).from(eventSeries).where(series)),
      ),
    )
}

/**
 * Restore's part for the merged series of one calendar: each keeps the deleted
 * days it ran on itself, for Undo, and drops the others. A day stands on the
 * list of every part of one series in Google, so Restore may just have given it
 * back in another part, and the next part Google splits off would take it from
 * this list and lose that session again.
 */
export function ownDaysOnly(userId: string, calendarId: string, now: Date): BatchItem<'pg'> {
  const link = and(
    eq(googleEventLinks.userId, userId),
    eq(googleEventLinks.calendarId, calendarId),
    eq(googleEventLinks.kind, 'series'),
    eq(googleEventLinks.seriesId, eventSeries.id),
    isMergedLink(),
  )
  const dayOf = (at: SQL): SQL =>
    sql`to_char(${at} at time zone coalesce(${eventSeries.timeZone}, 'UTC'), 'YYYY-MM-DD')`
  const outside = sql`(split_part(skip, ' ', 1) < ${dayOf(sql`${eventSeries.startsAt}`)}
    or split_part(skip, ' ', 1) > (select ${dayOf(endBeforeMerge)} from ${googleEventLinks} where ${link}))`
  const skips = sql`unnest(${eventSeries.importSkips}) with ordinality as listed (skip, place)`
  return db
    .update(eventSeries)
    .set({
      importSkips: sql`(select array_agg(skip order by place) filter (where ${outside} is not true)
        from ${skips})`,
      updatedAt: SERIES_STAMP,
    })
    .where(
      and(
        eq(eventSeries.userId, userId),
        sql`${eventSeries.id} in ${standingSources(userId, now)}`,
        sql`exists (select 1 from ${googleEventLinks} where ${link})`,
        sql`exists (select 1 from ${skips} where ${outside})`,
      ),
    )
}

// "This and following" in Google ends a series and gives its later part a new
// id: the first one with `_R<date or instant>` added, and a cut of a later part
// may add another. Only Google writes an event's id. An iCalUID comes from
// whoever sent the event and may end the same way, so it names no part.
// The ending itself: `LATER_PARTS`.
const BEGINNING = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/

interface SeriesPart {
  /** The id the parts of one series in Google share. */
  readonly base: string
  /** When this part begins, as Google writes it; empty for the first part. */
  readonly from: string
}

function partOf(id: string): SeriesPart {
  const [suffix = ''] = LATER_PARTS.exec(id) ?? []
  return { base: importKey(id), from: suffix.slice(suffix.lastIndexOf('R') + 1) }
}

/** Whether `from` is a date, or an instant, that exists. */
function isBeginning(from: string): boolean {
  const iso = from.replace(
    BEGINNING,
    (_, y: string, m: string, d: string, h = '00', min = '00', s = '00') =>
      `${y}-${m}-${d}T${h}:${min}:${s}Z`,
  )
  return !Number.isNaN(Date.parse(iso))
}

/**
 * The id of the later part `item` is, or is an instance of; null for any other
 * item, and for one whose beginning can not be read: that one comes in.
 */
function laterPartId(item: GoogleEvent): string | null {
  const id = item.recurringEventId ?? item.id
  return id && isBeginning(partOf(id).from) ? id : null
}

/**
 * `items` without the later parts of a series a merge took in, and their
 * instances: "this and following" in Google after the merge makes them, and no
 * link names them. A later part goes by the one it was cut from, the linked part
 * that begins last before it; one with a link of its own goes by that link, and
 * one that begins after that part had ended before the merge is no part of what
 * was merged (Restore may have cleared its link). Once the merge stands no longer
 * (`standingSources`) they come in, as they do after Undo, when the first part's
 * link is the import's again.
 */
export async function withoutMergedParts(
  userId: string,
  items: readonly GoogleEvent[],
  now: Date,
): Promise<readonly GoogleEvent[]> {
  const later = items.map(laterPartId).filter((id) => id !== null)
  const bases = [...new Set(later.map((id) => partOf(id).base))]
  if (bases.length === 0) return items
  const links = await db
    .select({
      id: googleEventLinks.googleEventId,
      merged: sql<boolean>`${isMergedLink()} and ${googleEventLinks.seriesId} in ${standingSources(userId, now)}`,
      endDay: sql<string | null>`to_char(${endBeforeMerge} at time zone 'UTC', 'YYYYMMDD')`,
    })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        isNull(googleEventLinks.recurringEventId),
        inArray(
          sql`regexp_replace(${googleEventLinks.googleEventId}, ${LATER_PARTS.source}, '')`,
          bases,
        ),
      ),
    )
  const parts = links.map((link) => ({ ...link, ...partOf(link.id) }))
  const isHeld = (item: GoogleEvent): boolean => {
    const id = laterPartId(item)
    if (id === null || parts.some((part) => part.id === id)) return false
    const { base, from } = partOf(id)
    const earlier = parts.filter((part) => part.base === base && part.from < from)
    const last = earlier.reduce((latest, part) => (part.from > latest ? part.from : latest), '')
    return earlier.some(
      ({ merged, endDay, from: begins }) =>
        merged && begins === last && (endDay === null || from.slice(0, endDay.length) < endDay),
    )
  }
  return items.filter((item) => !isHeld(item))
}
