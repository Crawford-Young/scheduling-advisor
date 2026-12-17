// Google Calendar import (#377 PR 2b): the collapse of duplicate imports
// already stored, in LOG mode. A meeting imported from two calendars before
// "import once" (sync.ts, `readUidOwners`) has a row in each; this reads one
// person's links that share a uid key across calendars, plans the collapse
// (`collapse-plan.ts`, pure) and logs counts and row ids. It writes NOTHING:
// the apply path is a later PR, which flips `COLLAPSE_MODE` and adds the
// writes; none exist here. Plain server-only, never 'use server' and never
// client-reachable: it takes the caller's `userId` and reads only that
// person's rows. Two goal ties are read as one bit each (`goalDoneTie`,
// `goalSeriesTie`), under the #377 director ruling, the shape of #667 and held
// by tests/unit/goals-privacy.test.ts: never a goal row, id, title or count.
// docs/agents/google-import.md, "Collapsing stored duplicates".
import { and, eq, exists, inArray, isNotNull, isNull, ne, sql, type SQL } from 'drizzle-orm'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import {
  checkIns,
  eventSeries,
  events,
  goalSeriesLinks,
  goals,
  googleEventLinks,
} from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  HOLDING_STATES,
  SLOT_ONLY_KIND,
  hasUserData,
  holdsRow,
  planCollapse,
  type CollapseLink,
  type CollapsePlan,
  type LoserAction,
} from '@/server/google-import/collapse-plan'

/**
 * What the collapse does with its plan. `log` (#377 PR 2b) plans and logs and
 * writes nothing; there is no apply path yet. A later PR flips this constant
 * and adds the writes (retire through the sync's guarded delete, detach).
 */
export const COLLAPSE_MODE = 'log' as const
/** The most links one run plans; the reader asks for one more, to see a cut. */
export const MAX_COLLAPSE_LINKS = 1000
/** The most loser ids of each action one log line carries; the counts stay whole. */
export const MAX_LOGGED_IDS = 50

/** The other calendar's link holding the same uid key. */
const otherLinks = alias(googleEventLinks, 'other_links')
/** A linked series' own rows, for the edits the person made on one of them. */
const OCCURRENCES = 'occurrences'
const occurrences = alias(events, OCCURRENCES)
/** A fallback master's instance and override links and their rows: what its delete retires. */
const CHILD_LINKS = 'child_links'
const childLinks = alias(googleEventLinks, CHILD_LINKS)
const CHILD_ROWS = 'child_rows'
const childRows = alias(events, CHILD_ROWS)

/** The fill columns a row and a series share, from any of the tables or aliases read here. */
interface FillColumns {
  readonly tracked: AnyPgColumn
  readonly visibility: AnyPgColumn
  readonly locationVisible: AnyPgColumn
  readonly descriptionVisible: AnyPgColumn
  readonly color: AnyPgColumn
  readonly weeklyTarget: AnyPgColumn
  readonly remindMinutesBefore: AnyPgColumn
  readonly details: AnyPgColumn
}

/** A row's columns `rowEdited` reads beyond the fill ones. */
interface RowColumns extends FillColumns {
  readonly status: AnyPgColumn
  readonly fixed: AnyPgColumn
}

/**
 * A fill field the import never writes differs from what it writes (plan.ts
 * inserts every row and series private, uncoloured, with no reminder and no
 * detail blocks, and untracked but for a row it adds to a stored series, which
 * copies that series' `tracked`, #798, `insertEvent`): the person changed it.
 * A copied value is the person's own series switch, so it counts too. No title or time
 * edit is read, and no `updated_at`: the sync rewrites an active link's row
 * from Google, and system writers stamp a detached one's series too (the sync
 * ending a series Google deleted, the generation sweep adding occurrences), so
 * a stamp is no evidence of the person. Nothing is lost by it: a detached
 * loser is a no-op (`already-detached`), its row and edits left as they are.
 */
function fillEdited(t: FillColumns): SQL {
  return sql`(${t.tracked} or ${t.visibility} <> 'private' or ${t.locationVisible} or ${t.descriptionVisible} or ${t.color} is not null or ${t.weeklyTarget} is not null or ${t.remindMinutesBefore} is not null or ${t.details} <> '[]'::jsonb)`
}

/** A row the person completed, fixed or edited (`fillEdited`). */
function rowEdited(t: RowColumns): SQL {
  return sql`(${t.status} = 'completed' or ${t.fixed} or ${fillEdited(t)})`
}

/**
 * The ids of a fallback master's child rows (that meet `where`): the rows the
 * sync's delete of a fallback master retires, its `instance` links' through
 * `retire` and its `override` links' (a series-to-fallback change leaves them
 * active) through `applyDelete` in plan.ts, so a fallback is scored by them as
 * a series is by its own. Each child link is the person's, in the master's
 * calendar, and its row is joined on `id` AND `user_id`. Empty for any other
 * kind of link.
 */
function fallbackChildRows(where?: SQL): SQL {
  return sql`select ${childRows.id} from ${googleEventLinks} ${sql.identifier(CHILD_LINKS)} join ${events} ${sql.identifier(CHILD_ROWS)} on ${childRows.id} = ${childLinks.eventId} and ${childRows.userId} = ${childLinks.userId} where ${googleEventLinks.kind} = 'fallback' and ${childLinks.userId} = ${googleEventLinks.userId} and ${childLinks.calendarId} = ${googleEventLinks.calendarId} and ${childLinks.recurringEventId} = ${googleEventLinks.googleEventId} and ${childLinks.kind} in ('instance', 'override')${where === undefined ? sql`` : sql` and ${where}`}`
}

/** The ids of a series link's own rows (that meet `where`), each the person's. */
function seriesRows(where?: SQL): SQL {
  return sql`select ${occurrences.id} from ${events} ${sql.identifier(OCCURRENCES)} where ${occurrences.userId} = ${googleEventLinks.userId} and ${occurrences.seriesId} = ${googleEventLinks.seriesId}${where === undefined ? sql`` : sql` and ${where}`}`
}

/**
 * Whether a goal of `userId`'s names the `events` row in scope as its done
 * event (a milestone's `done_event_id`): one bit, never a goal row, id or
 * title. Deleting the row would empty it (ON DELETE SET NULL). The #377
 * director ruling allows this read in this one non-exported function, called
 * only from `readDuplicates` with its own `userId` (#667's shape, pinned by
 * tests/unit/goals-privacy.test.ts).
 */
function goalDoneTie(userId: string): SQL {
  return sql`exists (select 1 from ${goals} where ${goals.doneEventId} = ${events.id} and ${goals.userId} = ${userId})`
}

/**
 * Whether a goal of `userId`'s is linked to the `event_series` row in scope
 * (`goal_series_links`, which a series delete cascades away): one bit, as
 * `goalDoneTie`, under the same ruling and the same pin.
 */
function goalSeriesTie(userId: string): SQL {
  return sql`exists (select 1 from ${goalSeriesLinks} where ${goalSeriesLinks.seriesId} = ${eventSeries.id} and ${goalSeriesLinks.userId} = ${userId})`
}

/**
 * Whether one of the rows a retire of the link would delete (its target, a
 * series' own rows, a fallback master's child rows), each the person's, meets
 * `tie`, read over the `events` row this subquery puts in scope.
 */
function linkRowMeets(tie: SQL): SQL {
  return sql`exists (select 1 from ${events} where ${events.userId} = ${googleEventLinks.userId} and (${events.id} = ${googleEventLinks.eventId} or ${events.id} in (${seriesRows()}) or ${events.id} in (${fallbackChildRows()})) and ${tie})`
}

/**
 * One person's links whose uid key (`uidKeyOf`) another of their calendars
 * holds, each with what the person added to its row. One statement, bounded
 * by `MAX_COLLAPSE_LINKS + 1` and ordered by uid key so a cut can only split
 * the last meeting. Each target is joined on `id` AND `user_id`; a series
 * counts the check-ins (by series id, or by the event id of one of its rows:
 * a check-in may carry no series id) and edits of its own rows (`seriesRows`),
 * and a fallback master those of its instance and override rows
 * (`fallbackChildRows`). A goal tie of the person's (`goalDoneTie` on any of
 * those rows, `goalSeriesTie` on the series) folds into `edited`, the one data
 * bit: it is never a column of its own. Ids only, never a title.
 */
function readDuplicates(userId: string): Promise<CollapseLink[]> {
  const link = googleEventLinks
  const sharedKey = db
    .select({ one: sql`1` })
    .from(otherLinks)
    .where(
      and(
        eq(otherLinks.userId, link.userId),
        eq(otherLinks.icalUid, link.icalUid),
        sql`${otherLinks.originalStartAt} is not distinct from ${link.originalStartAt}`,
        ne(otherLinks.calendarId, link.calendarId),
        inArray(otherLinks.state, HOLDING_STATES),
        isNull(otherLinks.releasedAt),
        ne(otherLinks.kind, SLOT_ONLY_KIND),
      ),
    )
  return db
    .select({
      id: link.id,
      calendarId: link.calendarId,
      kind: link.kind,
      state: link.state,
      eventId: link.eventId,
      seriesId: link.seriesId,
      icalUid: link.icalUid,
      recurringEventId: link.recurringEventId,
      originalStartAt: link.originalStartAt,
      releasedAt: link.releasedAt,
      createdAt: link.createdAt,
      checkIns:
        sql<number>`(select count(*) from ${checkIns} where ${checkIns.userId} = ${link.userId} and (${checkIns.eventId} = ${link.eventId} or ${checkIns.seriesId} = ${link.seriesId} or ${checkIns.eventId} in (${seriesRows()}) or ${checkIns.eventId} in (${fallbackChildRows()})))`.mapWith(
          Number,
        ),
      edited: sql<boolean>`(coalesce(${rowEdited(events)}, false) or coalesce(${fillEdited(eventSeries)}, false) or exists (${seriesRows(rowEdited(occurrences))}) or exists (${fallbackChildRows(rowEdited(childRows))}) or ${linkRowMeets(goalDoneTie(userId))} or ${goalSeriesTie(userId)})`,
      fixed: sql<boolean>`coalesce(${events.fixed}, ${eventSeries.fixed}, false)`,
    })
    .from(link)
    .leftJoin(events, and(eq(events.id, link.eventId), eq(events.userId, link.userId)))
    .leftJoin(
      eventSeries,
      and(eq(eventSeries.id, link.seriesId), eq(eventSeries.userId, link.userId)),
    )
    .where(
      and(
        eq(link.userId, userId),
        inArray(link.state, HOLDING_STATES),
        isNull(link.releasedAt),
        isNotNull(link.icalUid),
        ne(link.kind, SLOT_ONLY_KIND),
        exists(sharedKey),
      ),
    )
    .orderBy(link.icalUid, sql`${link.originalStartAt} nulls first`, link.id)
    .limit(MAX_COLLAPSE_LINKS + 1)
}

/** The loser ids of one action, at most `MAX_LOGGED_IDS`: row ids only. */
function loserIds(plan: CollapsePlan, action: LoserAction) {
  return plan.groups
    .flatMap((group) => group.losers.filter((loser) => loser.action === action))
    .slice(0, MAX_LOGGED_IDS)
    .map(({ link }) => ({ linkId: link.id, eventId: link.eventId, seriesId: link.seriesId }))
}

function countOf(plan: CollapsePlan, action: LoserAction): number {
  return plan.groups.flatMap((group) => group.losers).filter((l) => l.action === action).length
}

/**
 * The detached losers with data of the person's, left as they are while the
 * active copy is kept (director ruling, 16:23Z, Q1: "kept both: detached copy
 * has data"). A count only: never which data, a goal tie included.
 */
function keptBothDetachedData(plan: CollapsePlan): number {
  return plan.groups
    .flatMap((group) => group.losers)
    .filter((l) => l.action === 'already-detached' && hasUserData(l.link)).length
}

/**
 * Plans the collapse of `userId`'s stored duplicates and logs it (log mode:
 * no write). The log carries the internal user id, counts and link, event and
 * series ids, never a calendar id, an iCalUID or a title; it is written only
 * when there is a group or the read was cut. Never throws: a failure logs its
 * class name and returns null.
 */
export async function collapseDuplicates(userId: string): Promise<CollapsePlan | null> {
  try {
    const links = await readDuplicates(userId)
    const plan = planCollapse(links, MAX_COLLAPSE_LINKS)
    if (plan.groups.length > 0 || plan.truncated) {
      logger.info(
        {
          userId,
          mode: COLLAPSE_MODE,
          links: Math.min(links.length, MAX_COLLAPSE_LINKS),
          groups: plan.groups.length,
          held: plan.held,
          truncated: plan.truncated,
          // A held group keeps every link; only the ones holding a row are counted.
          keep: plan.groups.flatMap((group) => group.keep).filter(holdsRow).length,
          retire: countOf(plan, 'retire'),
          detach: countOf(plan, 'detach'),
          alreadyDetached: countOf(plan, 'already-detached'),
          keptBothDetachedData: keptBothDetachedData(plan),
          retireIds: loserIds(plan, 'retire'),
          detachIds: loserIds(plan, 'detach'),
        },
        'Google import duplicates planned (log only)',
      )
    }
    return plan
  } catch (err) {
    logger.error(
      { userId, errorName: errorName(unwrapQueryError(err)) },
      'Google import duplicate collapse failed',
    )
    return null
  }
}
