import { and, asc, eq, gt, isNull, not, or, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { EVENTS_GROUP_LIMIT } from '@/lib/events-view'
import { noCheckIn } from '@/server/check-in-kept'
import { googleLinkedSeries } from '@/server/google-import/links'
import { notLinked } from '@/server/google-import/skip-slots'
import { isAdded } from '@/server/queries/added-events'

// What "Add to series…" offers on the Events page (cybond-specs#46,
// docs/agents/series-and-habits.md): the one-offs `addToSeriesFor` takes and
// the series it takes them into, whatever the page's search and filters show.
// A plain server module: the id comes from the session here.

/** A one-off that can be added to a series. */
export interface AddableEvent {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** A series that events can be added to. */
export interface AddTarget {
  readonly id: string
  readonly title: string
  /** Tracked with a weekly target, which an added event does not count toward. */
  readonly hasTarget: boolean
}

export interface AddChoices {
  /** Soonest first, at most `EVENTS_GROUP_LIMIT`. */
  readonly events: readonly AddableEvent[]
  /** By title, at most `EVENTS_GROUP_LIMIT`. */
  readonly series: readonly AddTarget[]
}

const NONE: AddChoices = { events: [], series: [] }

/** The session user's one-offs that can be added at `now`, and their series still repeating. */
export async function getAddChoices(now: Date): Promise<AddChoices> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return NONE
  const [loose, repeating] = await Promise.all([
    db
      .select({
        id: events.id,
        title: events.title,
        // Never null here: the condition below takes only a start after now.
        startAt: sql<Date>`${events.startAt}`.mapWith(events.startAt),
        endAt: events.endAt,
        allDay: events.allDay,
      })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          isNull(events.seriesId),
          eq(events.status, 'pending'),
          gt(events.startAt, now),
          not(isAdded(userId)),
          notLinked(),
          noCheckIn(),
        ),
      )
      .orderBy(asc(events.startAt), asc(events.id))
      .limit(EVENTS_GROUP_LIMIT),
    db
      .select({
        id: eventSeries.id,
        title: eventSeries.title,
        hasTarget: sql<boolean>`(${eventSeries.tracked} and ${eventSeries.weeklyTarget} is not null)`,
      })
      .from(eventSeries)
      .where(
        and(
          eq(eventSeries.userId, userId),
          isNull(eventSeries.mergedIntoId),
          or(isNull(eventSeries.until), gt(eventSeries.until, now)),
        ),
      )
      .orderBy(sql`lower(${eventSeries.title})`, asc(eventSeries.id))
      .limit(EVENTS_GROUP_LIMIT),
  ])
  const linked = await googleLinkedSeries(
    userId,
    repeating.map((series) => series.id),
  )
  return { events: loose, series: repeating.filter((series) => !linked.has(series.id)) }
}
