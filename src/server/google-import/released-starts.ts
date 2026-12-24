// Google Calendar import (cybond-specs#44): what a series Google ended still
// fills, for the sweep and a rule edit in Cybond (#900). Server-only: it takes
// the caller's `userId`. The sync's own read is `readReleasedKept` (sync.ts).
import {
  and,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type Query,
  type SQL,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { checkIns, events, googleEventLinks } from '@/db/schema'
import { DESELECTED_ETAG } from '@/lib/google-import'
import type { KeptSpan } from '@/lib/series-generation'

/** A row an ended copy left behind, by the series its meeting is imported as now. */
export interface ReleasedRow {
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** The original slot of an override an ended copy kept, by the same series. */
export interface ReleasedSlot {
  readonly seriesId: string | null
  readonly originalStartAt: Date | null
  readonly childEventId: string | null
}

/** A query builder: every `await` of it sends the read again. */
interface UnsentRead<Row> extends PromiseLike<Row[]> {
  toSQL(): Query
}

/**
 * The released master links of the meeting a series master imports: one user, one
 * iCalUID. One names no series once the person deleted the ended one; its kept
 * overrides still hold their slots, as in a sync.
 */
function endedCopy() {
  const released = alias(googleEventLinks, 'released')
  const on = and(
    eq(released.userId, googleEventLinks.userId),
    eq(released.icalUid, googleEventLinks.icalUid),
    eq(released.kind, 'series'),
    isNotNull(released.releasedAt),
    ne(released.etag, DESELECTED_ETAG),
    or(isNull(released.seriesId), ne(released.seriesId, googleEventLinks.seriesId)),
  )
  return { released, on }
}

/**
 * The stored span of a kept all-day row, null for any other: it holds the slots
 * inside it, as a series' own does (`keptAllDaySpans`, #291). It was saved in a
 * zone of its own, so no one instant of it names its day in every series' zone.
 */
export function allDaySpan(row: {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
}): KeptSpan | null {
  const { startAt, endAt } = row
  return row.allDay && startAt !== null && endAt !== null ? { startAt, endAt } : null
}

/** A row still to start or, all-day, still under way at `now`: its span holds the days left. */
export function startsOrLastsPast(now: Date): SQL | undefined {
  return or(gt(events.startAt, now), and(eq(events.allDay, true), gt(events.endAt, now)))
}

/** Adds each row's start to its series' set in `into`. */
export function addStarts(
  into: Map<string, Set<number>>,
  rows: readonly { readonly seriesId: string | null; readonly startAt: Date | null }[],
): void {
  for (const { seriesId, startAt } of rows) {
    if (seriesId === null || startAt === null) continue
    into.set(seriesId, (into.get(seriesId) ?? new Set<number>()).add(startAt.getTime()))
  }
}

/**
 * An event an ended copy left behind and still ahead: the ended series' own rows
 * and its checked-in ones, out of any series now.
 */
function leftBehindBy(released: ReturnType<typeof endedCopy>['released']): SQL | undefined {
  const checkedIn = db
    .select({ id: checkIns.id })
    .from(checkIns)
    .where(
      and(
        eq(checkIns.userId, events.userId),
        eq(checkIns.eventId, events.id),
        eq(checkIns.seriesId, released.seriesId),
      ),
    )
  return and(
    eq(events.userId, googleEventLinks.userId),
    startsOrLastsPast(new Date()),
    or(eq(events.seriesId, released.seriesId), and(isNull(events.seriesId), exists(checkedIn))),
  )
}

/**
 * The imported series whose day a fixed event of an ended copy holds, null for
 * one that is not fixed: a column of the event's own DELETE (#1119), so a delete
 * that frees no day costs no statement more. As the hold itself
 * (`releasedRowStarts`), it asks nothing of the series' own link: a deselect
 * releases that one while its series keeps generating.
 */
export function heldDaySeriesIds(): SQL<string[] | null> {
  const { released, on } = endedCopy()
  const holding = db
    .selectDistinct({ id: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .innerJoin(released, on)
    .where(and(eq(googleEventLinks.kind, 'series'), leftBehindBy(released)))
  return sql`case when ${events.fixed} then array(${holding}) end`
}

/**
 * By imported series id, where the upcoming rows an ended copy of its meeting
 * left behind stand (`leftBehindBy`). `fixed` reads the fixed ones alone, which
 * hold a whole day, or the span of an all-day one (`allDaySpan`).
 */
export function releasedRowStarts(userId: string, only?: 'fixed'): UnsentRead<ReleasedRow> {
  const { released, on } = endedCopy()
  return db
    .select({
      seriesId: googleEventLinks.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
    })
    .from(googleEventLinks)
    .innerJoin(released, on)
    .innerJoin(
      events,
      and(leftBehindBy(released), only === 'fixed' ? eq(events.fixed, true) : undefined),
    )
    .where(and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.kind, 'series')))
}

/**
 * By imported series id, the original slots of the overrides an ended copy of its
 * meeting kept, each with its row's id: null once the person deleted that row.
 */
export function releasedOverrideSlots(userId: string): UnsentRead<ReleasedSlot> {
  const { released, on } = endedCopy()
  const override = alias(googleEventLinks, 'override')
  return db
    .select({
      seriesId: googleEventLinks.seriesId,
      originalStartAt: override.originalStartAt,
      childEventId: override.eventId,
    })
    .from(googleEventLinks)
    .innerJoin(released, on)
    .innerJoin(
      override,
      and(
        eq(override.userId, released.userId),
        eq(override.calendarId, released.calendarId),
        eq(override.recurringEventId, released.googleEventId),
        eq(override.kind, 'override'),
        isNull(override.releasedAt),
      ),
    )
    .where(and(eq(googleEventLinks.userId, userId), eq(googleEventLinks.kind, 'series')))
}
