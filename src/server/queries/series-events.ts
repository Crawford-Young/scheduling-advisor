import { and, asc, desc, eq, inArray, not, or, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, eventSeries } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import { checkInResultsSchema } from '@/lib/schemas/session-plan'
import { storedCheckInAnswer, type DayAnswer } from '@/lib/day-check-in'
import { SERIES_EVENTS_FIRST, SERIES_EVENTS_MAX, type SeriesOpen } from '@/lib/events-view'
import { distinctDays, type WeekdaySlot } from '@/lib/series-slots'
import { addedTo } from '@/server/queries/added-events'
import { seriesFamilyOf, stillUpcoming } from '@/server/queries/series-family'

// Plain module, not `'use server'`: called from the Events page only, never
// client-reachable. Owner-only (cybond-specs#57): identity comes from `auth()`,
// and every read binds the session user.

/** One event of a series, as its entry on the Events page lists it. */
export interface SeriesEventItem {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly status: 'pending' | 'completed'
  /** What its check-in (day or session) answers; null with none. */
  readonly checkIn: DayAnswer | null
  /** Added to the series by hand (cybond-specs#46): a one-off, no session of it. */
  readonly added: boolean
}

/** The events listed in one direction, in display order, and how many there are. */
export interface SeriesEventsDirection {
  readonly events: readonly SeriesEventItem[]
  readonly count: number
}

export interface SeriesEventsData {
  readonly seriesId: string
  /** The series' own title: an event still carrying it needs no title of its own on the page. */
  readonly title: string
  /** Each weekday's times, when one says more than the series' title and times (`distinctDays`). */
  readonly days: readonly WeekdaySlot[]
  /** Not over yet (or with no time), soonest first, those with no time last. */
  readonly upcoming: SeriesEventsDirection
  /** Over by now, latest start first. */
  readonly past: SeriesEventsDirection
}

/** A requested count within `SERIES_EVENTS_FIRST`..`SERIES_EVENTS_MAX`, so no caller reads more. */
function bounded(count: number): number {
  return Math.min(SERIES_EVENTS_MAX, Math.max(SERIES_EVENTS_FIRST, count))
}

/**
 * The signed-in user's events of one of their own series, in two directions,
 * each capped at the count `open` asks for (`SERIES_EVENTS_MAX` at most), with
 * both full counts and each event's check-in. Null when signed out or when the
 * series is not the user's: every read carries the session user's own
 * `user_id`, so a series id from the URL that names someone else's series
 * reads nothing of theirs. Ordered by `start_at` within the user and series,
 * which `events_user_series_start_idx` serves. A merge re-points the sources'
 * untouched upcoming events to the merged series and leaves the rest where they
 * were, so the series' events are its own and those of every series merged
 * into it, at any depth (cybond-specs#57), with the events added to any of
 * those (cybond-specs#46).
 */
export async function getSeriesEvents(
  open: SeriesOpen,
  now: Date,
): Promise<SeriesEventsData | null> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return null

  const family = seriesFamilyOf([open.seriesId], userId)
  const ofSeries = and(
    eq(events.userId, userId),
    or(sql`${events.seriesId} in ${family}`, addedTo(family, userId)),
  )
  // Unlike the page's Upcoming group, a completed event that is not over yet
  // stays upcoming here (`stillUpcoming`); everything else is past.
  const upcoming = stillUpcoming(now)
  const over = not(upcoming)
  const fields = {
    id: events.id,
    title: events.title,
    startAt: events.startAt,
    allDay: events.allDay,
    status: events.status,
    ownSeriesId: events.seriesId,
    endAt: events.endAt,
  }

  const [owned, counts, upcomingRows, pastRows] = await Promise.all([
    db
      .select({
        id: eventSeries.id,
        title: eventSeries.title,
        freq: eventSeries.freq,
        weekdays: eventSeries.weekdays,
        startMinutes: eventSeries.startMinutes,
        durationMin: eventSeries.durationMin,
        slots: eventSeries.slots,
        dayVariants: eventSeries.dayVariants,
      })
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, userId), eq(eventSeries.id, open.seriesId)))
      .limit(1),
    db
      .select({
        upcoming: sql<number>`count(*) filter (where ${upcoming})`.mapWith(Number),
        past: sql<number>`count(*) filter (where ${over})`.mapWith(Number),
      })
      .from(events)
      .where(ofSeries),
    db
      .select(fields)
      .from(events)
      .where(and(ofSeries, upcoming))
      // Ascending puts a start with no time last.
      .orderBy(asc(events.startAt), asc(events.id))
      .limit(bounded(open.upcoming)),
    db
      .select(fields)
      .from(events)
      .where(and(ofSeries, over))
      .orderBy(desc(events.startAt), desc(events.id))
      .limit(bounded(open.past)),
  ])
  const [series] = owned
  if (series === undefined) return null

  const shownIds = [...upcomingRows, ...pastRows].map((row) => row.id)
  const answers = new Map<string, DayAnswer | null>()
  if (shownIds.length > 0) {
    const stored = await db
      .select({ eventId: checkIns.eventId, routeId: checkIns.routeId, results: checkIns.results })
      .from(checkIns)
      .where(and(eq(checkIns.userId, userId), inArray(checkIns.eventId, shownIds)))
    for (const row of stored) {
      const parsed = checkInResultsSchema.safeParse(row.results)
      if (!parsed.success) reportMessage(`Invalid check-in results on event ${row.eventId}`)
      answers.set(
        row.eventId!,
        storedCheckInAnswer({
          routeId: row.routeId,
          results: parsed.success ? parsed.data : null,
        }),
      )
    }
  }

  // Built field by field: no column beyond these reaches the page.
  const toItem = (row: (typeof upcomingRows)[number]): SeriesEventItem => ({
    id: row.id,
    title: row.title,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: row.allDay,
    status: row.status,
    checkIn: answers.get(row.id) ?? null,
    added: row.ownSeriesId === null,
  })
  const [count] = counts
  return {
    seriesId: open.seriesId,
    title: series.title,
    days: distinctDays(series),
    upcoming: { events: upcomingRows.map(toItem), count: count?.upcoming ?? 0 },
    past: { events: pastRows.map(toItem), count: count?.past ?? 0 },
  }
}
