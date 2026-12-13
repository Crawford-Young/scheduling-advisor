import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { and, eq, ilike, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/pg-core'
import {
  EVENTS_PAGE_SIZE,
  pageCountFor,
  type EventsView,
  type TrackingFilter,
} from '@/lib/events-view'
import type { EventRowDb } from '@/server/queries/events'
import type { SeriesRowDb } from '@/server/queries/series'

/** One row of the Events table: a series (habit or repeating event) or a one-off event. */
export type EventTableEntry = SeriesTableEntry | EventTableEvent

interface SeriesTableEntry {
  readonly kind: 'series'
  readonly series: SeriesRowDb
}

interface EventTableEvent {
  readonly kind: 'event'
  readonly event: EventRowDb
}

/** What a page's series rows need from their occurrences: next start, fit and streak. */
export interface SeriesOccurrence {
  readonly id: string
  readonly seriesId: string | null
  readonly startAt: Date | null
  readonly status: string
  /** Only a tracked occurrence counts toward the streak (#798). */
  readonly tracked: boolean
}

export interface EventTableData {
  /** The page's rows, in display order. */
  readonly entries: readonly EventTableEntry[]
  /** Every occurrence of the page's series. */
  readonly occurrences: readonly SeriesOccurrence[]
  readonly total: number
  /** The page shown: the one asked for, clamped to the last. */
  readonly page: number
  readonly pageCount: number
}

const EMPTY_TABLE: EventTableData = {
  entries: [],
  occurrences: [],
  total: 0,
  page: 1,
  pageCount: 1,
}

const LIKE_SPECIAL = /[\\%_]/g
// Postgres's default LIKE escape character.
const LIKE_ESCAPE = '\\'
// "Type" sorts habits first, then repeating events, then one-offs.
const HABIT_RANK = 0
const REPEATING_RANK = 1
const ONE_OFF_RANK = 2
const COMPLETED: EventRowDb['status'] = 'completed'

/** `%q%` with the user's own `%`, `_` and `\` matched literally. */
function containsPattern(q: string): string {
  return `%${q.replace(LIKE_SPECIAL, (char) => `${LIKE_ESCAPE}${char}`)}%`
}

function trackingCondition(
  column: typeof events.tracked | typeof eventSeries.tracked,
  tracking: TrackingFilter,
): SQL | undefined {
  return tracking === 'all' ? undefined : eq(column, tracking === 'tracked')
}

/**
 * The ORDER BY of the page query, over the union's output columns (a union's
 * ORDER BY takes output columns only, never expressions); `id` keeps pages
 * stable. "When" puts every upcoming item first, by its next start in the
 * view's direction; then the past and completed ones, most recent first;
 * then those with no time at all. Ties go by title.
 */
function orderBy(view: EventsView): SQL[] {
  // Mapped, never spliced: no text from the view reaches the SQL.
  const dir = view.dir === 'desc' ? sql`desc` : sql`asc`
  const byTitle = sql`"sort_title" asc`
  const byId = sql`"id" asc`
  if (view.sort === 'type') return [sql`"type_rank" ${dir}`, byTitle, byId]
  if (view.sort === 'when') {
    return [sql`"upcoming_at" ${dir} nulls last`, sql`"past_at" desc nulls last`, byTitle, byId]
  }
  return [sql`"sort_title" ${dir}`, byId]
}

/**
 * One page of the signed-in user's Events table: every series they own and
 * every event of theirs with no series, searched by title, filtered by type
 * and tracking, sorted and paged in SQL (`EVENTS_PAGE_SIZE` rows, fixed).
 * Identity comes only from `auth()`, and every query carries the user's own
 * `user_id` predicate — including the next-start subquery and the
 * occurrence read — so no other user's row can reach the page.
 */
export async function getEventTable(view: EventsView, now: Date): Promise<EventTableData> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return EMPTY_TABLE

  const titleFilter = (column: typeof events.title | typeof eventSeries.title): SQL | undefined =>
    view.q === '' ? undefined : ilike(column, containsPattern(view.q))
  const includeSeries = view.type !== 'one-off'
  const includeEvents = view.type !== 'repeating'
  const seriesWhere = and(
    eq(eventSeries.userId, userId),
    titleFilter(eventSeries.title),
    trackingCondition(eventSeries.tracked, view.tracking),
  )
  const eventWhere = and(
    eq(events.userId, userId),
    isNull(events.seriesId),
    titleFilter(events.title),
    trackingCondition(events.tracked, view.tracking),
  )

  const [seriesCount, eventCount] = await Promise.all([
    includeSeries ? db.$count(eventSeries, seriesWhere) : 0,
    includeEvents ? db.$count(events, eventWhere) : 0,
  ])
  const total = seriesCount + eventCount
  if (total === 0) return EMPTY_TABLE
  const pageCount = pageCountFor(total)
  const page = Math.min(view.page, pageCount)

  // "When" splits every row in two (#757): `upcoming_at` is set only on what
  // comes next, `past_at` only on the rest, so `orderBy` can rank them apart.
  const nowAt = sql`${now.toISOString()}::timestamptz`
  // Written with an explicit alias: drizzle renders a column inside a select
  // field unqualified, which would read `id` off `events`, not the series.
  // A series comes next at its earliest occurrence after now (the "Next"
  // date its row shows); with none, it is past as of its latest one.
  const nextStart = sql<Date | null>`(select min("e"."start_at") from "events" as "e" where "e"."series_id" = "event_series"."id" and "e"."user_id" = ${userId} and "e"."start_at" > ${nowAt})`
  const lastStart = sql<Date | null>`(select max("e"."start_at") from "events" as "e" where "e"."series_id" = "event_series"."id" and "e"."user_id" = ${userId} and "e"."start_at" <= ${nowAt})`
  // A one-off comes next while it starts after now and is not done; a done,
  // started or timeless one is past (no time sorts last).
  const eventUpcoming = sql`(${events.startAt} > ${nowAt} and ${events.status} <> ${COMPLETED})`
  // A branch the type filter leaves out stays in the union but matches nothing.
  const excluded = (include: boolean): SQL | undefined => (include ? undefined : sql`false`)
  const keys = await unionAll(
    db
      .select({
        kind: sql<EventTableEntry['kind']>`'series'`.as('kind'),
        id: sql<string>`${eventSeries.id}`.as('id'),
        sortTitle: sql<string>`lower(${eventSeries.title})`.as('sort_title'),
        typeRank:
          sql<number>`case when ${eventSeries.tracked} then ${sql.raw(String(HABIT_RANK))} else ${sql.raw(String(REPEATING_RANK))} end`.as(
            'type_rank',
          ),
        upcomingAt: nextStart.as('upcoming_at'),
        pastAt: sql<Date | null>`case when ${nextStart} is null then ${lastStart} end`.as(
          'past_at',
        ),
      })
      .from(eventSeries)
      .where(and(seriesWhere, excluded(includeSeries))),
    db
      .select({
        kind: sql<EventTableEntry['kind']>`'event'`.as('kind'),
        id: sql<string>`${events.id}`.as('id'),
        sortTitle: sql<string>`lower(${events.title})`.as('sort_title'),
        typeRank: sql<number>`${sql.raw(String(ONE_OFF_RANK))}`.as('type_rank'),
        upcomingAt: sql<Date | null>`case when ${eventUpcoming} then ${events.startAt} end`.as(
          'upcoming_at',
        ),
        pastAt:
          sql<Date | null>`case when ${eventUpcoming} then null else ${events.startAt} end`.as(
            'past_at',
          ),
      })
      .from(events)
      .where(and(eventWhere, excluded(includeEvents))),
  )
    .orderBy(...orderBy(view))
    .limit(EVENTS_PAGE_SIZE)
    .offset((page - 1) * EVENTS_PAGE_SIZE)

  const seriesIds = keys.filter((key) => key.kind === 'series').map((key) => key.id)
  const eventIds = keys.filter((key) => key.kind === 'event').map((key) => key.id)
  const [seriesRows, eventRows, occurrences] = await Promise.all([
    seriesIds.length === 0
      ? []
      : db
          .select()
          .from(eventSeries)
          .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, seriesIds))),
    eventIds.length === 0
      ? []
      : db
          .select()
          .from(events)
          .where(and(eq(events.userId, userId), inArray(events.id, eventIds))),
    seriesIds.length === 0
      ? []
      : db
          .select({
            id: events.id,
            seriesId: events.seriesId,
            startAt: events.startAt,
            status: events.status,
            tracked: events.tracked,
          })
          .from(events)
          .where(and(eq(events.userId, userId), inArray(events.seriesId, seriesIds))),
  ])

  const seriesById = new Map(seriesRows.map((row) => [row.id, row]))
  const eventById = new Map(eventRows.map((row) => [row.id, row]))
  // A row deleted between the page query and these reads is simply skipped.
  const entries = keys.flatMap((key): EventTableEntry[] => {
    if (key.kind === 'series') {
      const series = seriesById.get(key.id)
      return series ? [{ kind: 'series', series }] : []
    }
    const event = eventById.get(key.id)
    return event ? [{ kind: 'event', event }] : []
  })

  return { entries, occurrences, total, page, pageCount }
}
