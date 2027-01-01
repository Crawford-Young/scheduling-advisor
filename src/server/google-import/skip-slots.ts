// Google Calendar import (cybond-specs#44): the slots an imported series must
// never generate into. A plain server-only module, never 'use server' and never
// client-reachable: it takes the caller's `userId`. Model: docs/agents/google-import.md.
import { and, eq, exists, gt, inArray, isNull, notExists, or, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks } from '@/db/schema'
import type { GoogleLinkState } from '@/lib/google-import'
import { atRuleTime } from '@/lib/google-rrule'
import { zonedWallClock, type KeptSpan } from '@/lib/series-generation'
import { movedSeriesSlot, type MovedSeries } from '@/lib/wall-clock-shift'
import {
  addStarts,
  allDaySpan,
  releasedOverrideSlots,
  releasedRowStarts,
  type ReleasedRow,
} from './released-starts'

const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
/** The zone a series with none is read in, as `movedSeriesSlot` reads it. */
const DEFAULT_SERIES_TIME_ZONE = 'UTC'

/**
 * One master link joined to its series and to one of its `override` or
 * `cancelled` children, or a detached `instance` one (or none).
 */
export interface SkipSlotRow extends MovedSeries {
  readonly seriesId: string
  /** The master link's state: a `detached` one no longer follows Google (#482). */
  readonly masterState: GoogleLinkState
  readonly exdates: unknown
  readonly originalStartAt: Date | null
  /** The row the child still names, if any: null once its row is gone (ON DELETE SET NULL). */
  readonly childEventId: string | null
  /** The series' first start: Google's DTSTART, moved by any "All in series" move. */
  readonly startsAt: Date | null
}

/**
 * Whether a skipped slot (an EXDATE or a child's original start) is a slot of
 * Google's own rule (#756): at the rule's time of day in Google's frame. That
 * time is the series' rule time less its offset when the rule resolves to the
 * series' first start on its day (the import writes it so, and an "All in
 * series" move shifts both, so a first start the move put at a spring-forward
 * gap's end still reads as the moved rule time, #616), else the first start's
 * own wall clock less the offset (a rule edit in Cybond moves the rule's time
 * but never that start, #518). Google lists its exceptions on those slots only;
 * an RDATE is never on one (the mapper drops it there as the rule's own
 * occurrence), so an RDATE occurrence's link, whatever its state or etag (a
 * calendar deselected with its rows kept included), or an EXDATE cancelling an
 * RDATE, never empties a rule day. Only the time is read: a day the rule as it
 * stands does not generate on is skipped or not to the same effect. A series
 * with no first start keeps every slot, as before. A first start Google gave
 * inside a gap is the instant Google returns, past the gap; the mapper reads
 * the rule's time from that same instant, so the two agree.
 */
function onGoogleRuleTime(row: SkipSlotRow, slot: Date): boolean {
  if (row.startsAt === null) return true
  const timeZone = row.timeZone ?? DEFAULT_SERIES_TIME_ZONE
  const start = zonedWallClock(timeZone, row.startsAt)
  const startMinutes = atRuleTime(row.startsAt, timeZone, row.startMinutes)
    ? row.startMinutes
    : start.hour * MINUTES_PER_HOUR + start.minute
  const minutes = startMinutes - row.importOffsetMin
  const ruleMinutes = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return atRuleTime(slot, timeZone, ruleMinutes)
}

/**
 * Folds the joined rows into each series' skipped slot instants (epoch ms).
 * Google's slots are in Google's frame; a series moved in Cybond since has
 * them moved by its offset on its own wall clock, from the rule's own time
 * (`movedSeriesSlot`), as the move moved its rule, so each lands where the
 * moved rule generates, a DST night included (#497). An EXDATE or a child's
 * original start off Google's rule time (an RDATE occurrence's) is left out
 * (`onGoogleRuleTime`), so its day keeps the rule's occurrence. A detached
 * master no longer follows Google (#482, owner ruling A): its EXDATEs and the
 * slots of children whose row is gone fill again, and only a child whose row
 * still stands keeps its original slot, which that row stands in for.
 */
export function foldSkipSlots(rows: readonly SkipSlotRow[]): Map<string, Set<number>> {
  const slots = new Map<string, Set<number>>()
  for (const row of rows) {
    const set = slots.get(row.seriesId) ?? new Set<number>()
    slots.set(row.seriesId, set)
    const add = (ms: number): void => {
      set.add(movedSeriesSlot(row, new Date(ms)).getTime())
    }
    const followsGoogle = row.masterState !== 'detached'
    const exdates = followsGoogle && Array.isArray(row.exdates) ? row.exdates : []
    for (const exdate of exdates) {
      const ms = typeof exdate === 'string' ? Date.parse(exdate) : Number.NaN
      if (!Number.isNaN(ms) && onGoogleRuleTime(row, new Date(ms))) add(ms)
    }
    const original = row.originalStartAt
    const stands = followsGoogle || row.childEventId !== null
    if (original !== null && stands && onGoogleRuleTime(row, original)) add(original.getTime())
  }
  return slots
}

/**
 * The fixed rows ended copies of `userId`'s meetings left, already sent: the one
 * read a sweep or a rule edit hands to `importedSkipSlots` and `importedAllDaySpans`.
 */
export async function importedFixedRows(userId: string): Promise<readonly ReleasedRow[]> {
  return releasedRowStarts(userId, 'fixed')
}

/**
 * Every imported series of `userId` with the slots Google does not hold: the
 * master's EXDATEs and the original slots of its cancelled and overridden
 * instances (an override's event stands in for its slot, as does the row a
 * detached `instance` link kept through an adoption, #898), each on Google's
 * rule time (an RDATE occurrence's slot is not one, `foldSkipSlots`), moved by the
 * series' `importOffsetMin` (`foldSkipSlots`). A detached master keeps only
 * the original slots of its children whose row still stands (#482,
 * `foldSkipSlots`); of the children only an `instance` one's state is read. Two
 * queries beside `fixedRows` for the whole sweep, keyed by series id; a series with no master link
 * is absent. What an ended copy of the meeting left behind is added (#900): the
 * original slots of the overrides it kept, folded as the series' own, and the
 * starts of its `fixedRows` (`importedFixedRows`; an all-day one is `importedAllDaySpans`'). The sweep
 * and a rule edit hold each slot's whole day (`skippedDays`). A sync reads its own
 * (`readReleasedKept`): the fixed rows by day too, so one the person moved to
 * another of the rule's days leaves Google's own meeting there out (the row
 * stores no original slot to hold instead), but the overrides' slots by instant,
 * which differs only where a weekday has a start time of its own.
 */
export async function importedSkipSlots(
  userId: string,
  fixedRows: Promise<readonly ReleasedRow[]>,
  following: ReadonlySet<string> = new Set(),
): Promise<Map<string, Set<number>>> {
  const child = alias(googleEventLinks, 'child')
  const links = db
    .select({
      seriesId: eventSeries.id,
      masterState: googleEventLinks.state,
      exdates: googleEventLinks.exdates,
      originalStartAt: child.originalStartAt,
      childEventId: child.eventId,
      startsAt: eventSeries.startsAt,
      timeZone: eventSeries.timeZone,
      startMinutes: eventSeries.startMinutes,
      importOffsetMin: eventSeries.importOffsetMin,
      dayVariants: eventSeries.dayVariants,
    })
    .from(googleEventLinks)
    // The link's own user's series: a link never surfaces another person's row.
    .innerJoin(
      eventSeries,
      and(
        eq(eventSeries.id, googleEventLinks.seriesId),
        eq(eventSeries.userId, googleEventLinks.userId),
      ),
    )
    .leftJoin(
      child,
      and(
        eq(child.userId, googleEventLinks.userId),
        eq(child.calendarId, googleEventLinks.calendarId),
        eq(child.recurringEventId, googleEventLinks.googleEventId),
        or(
          inArray(child.kind, ['override', 'cancelled']),
          and(eq(child.kind, 'instance'), eq(child.state, 'detached')),
        ),
      ),
    )
    .where(and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.kind, 'series')))
  const [read, fixed, overrides] = await Promise.all([
    links,
    fixedRows,
    releasedOverrideSlots(userId),
  ])
  const rows = read.map((row): (typeof read)[number] =>
    following.has(row.seriesId) ? { ...row, masterState: 'active' } : row,
  )
  // Read on the new series' own rule and offset, as its own overrides' slots are.
  const masters = new Map(rows.map((row) => [row.seriesId, row]))
  const ended = overrides.flatMap(({ seriesId, ...slot }): SkipSlotRow[] => {
    const master = seriesId === null ? undefined : masters.get(seriesId)
    return master ? [{ ...master, ...slot }] : []
  })
  const slots = foldSkipSlots([...rows, ...ended])
  addStarts(
    slots,
    fixed.filter((row) => allDaySpan(row) === null),
  )
  return slots
}

/**
 * By imported series id, the spans of the all-day ones of the `fixedRows` an ended copy of its
 * meeting left behind (#898), for the sweep and a rule edit: a slot inside one
 * gets no occurrence, one outside does, though it is on the same local day.
 */
export async function importedAllDaySpans(
  fixedRows: Promise<readonly ReleasedRow[]>,
): Promise<Map<string, KeptSpan[]>> {
  const spans = new Map<string, KeptSpan[]>()
  for (const row of await fixedRows) {
    const span = allDaySpan(row)
    if (row.seriesId === null || span === null) continue
    spans.set(row.seriesId, [...(spans.get(row.seriesId) ?? []), span])
  }
  return spans
}

/**
 * Where the rows a series master's `instance` links still point at stand
 * (#904), by the master's series id, `userId`'s only: the off-rule rows a
 * fallback master's adoption kept (#756), their links left `instance` links,
 * detached. Such a row never joins the series, so the series' own read never
 * sees it, and a row the person moved onto a slot of the rule would get a twin
 * beside it from every later generation. Each holds its own instant, never
 * its day (as Google, which shows the rule's own instance on that day when the
 * row stands at another time), whatever its status. Every join is on id AND
 * user_id, the master's in its own calendar. The rows an ended copy of the
 * meeting left behind are added (#900), by instant too; its kept overrides'
 * original slots are `importedSkipSlots`'.
 */
export async function keptInstanceStarts(userId: string): Promise<Map<string, Set<number>>> {
  const master = alias(googleEventLinks, 'master')
  const instances = db
    .select({ seriesId: master.seriesId, startAt: events.startAt })
    .from(googleEventLinks)
    .innerJoin(
      master,
      and(
        eq(master.userId, googleEventLinks.userId),
        eq(master.calendarId, googleEventLinks.calendarId),
        eq(master.googleEventId, googleEventLinks.recurringEventId),
        eq(master.kind, 'series'),
      ),
    )
    .innerJoin(
      events,
      and(eq(events.id, googleEventLinks.eventId), eq(events.userId, googleEventLinks.userId)),
    )
    .where(and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.kind, 'instance')))
  const starts = new Map<string, Set<number>>()
  for (const rows of await Promise.all([instances, releasedRowStarts(userId)]))
    addStarts(starts, rows)
  return starts
}

/**
 * A link to the row of the `events` statement it sits in, whatever the link's
 * kind, state or calendar: the subquery of an EXISTS or NOT EXISTS. It names
 * the row's own user too, as `freeMasters` does (manage.ts): a link and its
 * event always share one, so this narrows nothing and holds if that ever fails.
 */
function linkToEvent() {
  return db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, events.userId), eq(googleEventLinks.eventId, events.id)))
}

/**
 * The condition of an `events` statement that leaves out every row a link
 * points at: an imported event (in a series, an `override`'s kept occurrence)
 * is the import's to remove, never a bulk rebuild's. The sync's own series
 * clear has the same rule; a rule edit in Cybond (`editRule`,
 * src/server/core/series.ts) takes it from here (#416), since only this
 * directory may name the table.
 */
export function notLinked(): SQL {
  return notExists(linkToEvent())
}

/**
 * `notLinked()` for a statement that reads `event_series`: leaves out every
 * series a link points at, an imported one. True too for the null series of a
 * left join, so an event in no series passes.
 */
export function seriesNotLinked(): SQL {
  const linkToSeries = db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, eventSeries.userId),
        eq(googleEventLinks.seriesId, eventSeries.id),
      ),
    )
  return notExists(linkToSeries)
}

/**
 * The condition that a series was never an import's: it has no mark
 * (cybond-specs#91), and no link points at it. The link counts for a row that
 * code from before the marks wrote. True for the null series of a left join.
 */
export function seriesNotImported(): SQL {
  return and(isNull(eventSeries.importFrom), seriesNotLinked())!
}

/**
 * The same of an event, on a statement that joins its series: neither is marked
 * or linked. Which rows Cy's context block and a Retry leave out, both of them.
 */
export function notImported(): SQL {
  return and(isNull(events.importKeys), notLinked(), seriesNotImported())!
}

/**
 * The complement of `notLinked()`: the condition of an `events` statement that
 * keeps only the rows a link points at, the rows a rule edit's DELETE spares
 * (src/server/core/series.ts counts them for the edit dialog, #481).
 */
export function linked(): SQL {
  return exists(linkToEvent())
}

/**
 * Where the rows `notLinked()` keeps out of a rule edit's DELETE stand: the
 * start instants (epoch ms) of `seriesId`'s pending events after `after` that
 * a link points at, `userId`'s only. The edit's plan reads those rows as
 * removed, so it is told their instants and puts no new occurrence on one
 * (`replacing.keptStartAtMs`, src/server/generation.ts). The series' kept
 * off-rule rows after `after` are added (`keptInstanceStarts`, #904): outside
 * the series, they are never read by the plan at all.
 */
export async function linkedStartsAfter(
  userId: string,
  seriesId: string,
  after: Date,
): Promise<Set<number>> {
  const [rows, kept] = await Promise.all([
    db
      .select({ startAt: events.startAt })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          eq(events.seriesId, seriesId),
          eq(events.status, 'pending'),
          gt(events.startAt, after),
          exists(linkToEvent()),
        ),
      ),
    keptInstanceStarts(userId),
  ])
  const starts = new Set<number>()
  for (const row of rows) {
    if (row.startAt !== null) starts.add(row.startAt.getTime())
  }
  for (const at of kept.get(seriesId) ?? []) {
    if (at > after.getTime()) starts.add(at)
  }
  return starts
}
