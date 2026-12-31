import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, seriesMergeEvents, seriesMerges } from '@/db/schema'
import { and, eq, ilike, inArray, isNotNull, isNull, not, sql, type SQL } from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/pg-core'
import {
  EVENTS_GROUP_LIMIT,
  showsPast,
  type EventsView,
  type TrackingFilter,
} from '@/lib/events-view'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import type { EventRowDb } from '@/server/queries/events'
import type { SeriesRowDb } from '@/server/queries/series'
import { EVENT_ROW_COLUMNS, SERIES_ROW_COLUMNS } from '@/server/row-columns'
import {
  outerSeriesFamily,
  seriesFamilyOf,
  seriesRoot,
  stillUpcoming,
} from '@/server/queries/series-family'
import { addRecordsOf, isAdded } from '@/server/queries/added-events'
import { zoneClock } from '@/server/zone-clock'

/** A series (habit or repeating event) with its next occurrence, if any is ahead. */
export interface SeriesTableEntry {
  readonly kind: 'series'
  readonly series: SeriesRowDb
  readonly nextStart: Date | null
  /** The end of the next occurrence when it is all-day (its start when it has none); else null. */
  readonly nextAllDayEnd: Date | null
}

/** A one-off: an event with no series, and added to none. */
export interface EventTableEvent {
  readonly kind: 'event'
  readonly event: EventRowDb
}

/** One entry of the Events list: a series or a one-off event. */
export type EventTableEntry = SeriesTableEntry | EventTableEvent

/** A group's rows (at most `EVENTS_GROUP_LIMIT`, in display order) and how many match. */
export interface EventGroup<Entry extends EventTableEntry = EventTableEntry> {
  readonly entries: readonly Entry[]
  readonly count: number
}

/** Completed sessions of one series in one week (keyed as `zonedWeekKey` keys it). */
export interface SeriesWeekCount {
  readonly seriesId: string
  /** The week's Sunday in `weekZone`, `YYYY-MM-DD`. */
  readonly week: string
  /** Every completed session, tracked or not: the week's fit. */
  readonly count: number
  /** Those done while tracked: only they count toward the streak (#798). */
  readonly trackedCount: number
}

/**
 * The sessions one series holds, split as its expanded list splits them: those
 * upcoming (`stillUpcoming`) and the rest. A series merged into the one shown
 * is counted under the shown one's id, so a series may have several entries.
 * The events added to it (cybond-specs#46) are listed there too, so they count.
 */
export interface SeriesSessionCount {
  readonly seriesId: string
  readonly upcoming: number
  readonly past: number
}

export interface EventTableData {
  /** One-offs still ahead: not completed and not over yet (ending after now), or with no time. */
  readonly upcoming: EventGroup<EventTableEvent>
  /** Series still running: no end, an end ahead, or an occurrence after now. */
  readonly recurring: EventGroup<SeriesTableEntry>
  /** Everything else. Its rows are read only while the view has Past open. */
  readonly past: EventGroup
  /** Per-week completions of every series shown, for this week's fit and the streak. */
  readonly weekCounts: readonly SeriesWeekCount[]
  /** Session totals of every series shown. */
  readonly sessionCounts: readonly SeriesSessionCount[]
  /** The zone `weekCounts` are keyed in: the viewer's, or UTC when nobody knows it. */
  readonly weekZone: string
}

const LIKE_SPECIAL = /[\\%_]/g
// Postgres's default LIKE escape character.
const LIKE_ESCAPE = '\\'
const COMPLETED: EventRowDb['status'] = 'completed'
const WEEK_KEY_FORMAT = 'YYYY-MM-DD'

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

function emptyData(weekZone: string): EventTableData {
  return {
    upcoming: { entries: [], count: 0 },
    recurring: { entries: [], count: 0 },
    past: { entries: [], count: 0 },
    weekCounts: [],
    sessionCounts: [],
    weekZone,
  }
}

/**
 * Completed sessions per series and week, the week named by its Sunday in
 * `timeZone`, all of them and those done while tracked. The zone is the
 * viewer's `tz` cookie, read as UTC when nobody knows it (`weekZone` says which
 * zone was used); Postgres is sent its offsets, never its name (`zoneClock`).
 * Grouped by position: the clock repeated in GROUP BY would be a different
 * expression.
 */
async function readWeekCounts(
  userId: string,
  seriesIds: readonly string[],
  timeZone: string,
): Promise<Pick<EventTableData, 'weekCounts' | 'weekZone'>> {
  const weekZone = resolveViewerTimeZone(timeZone)
  if (seriesIds.length === 0) return { weekCounts: [], weekZone }
  const local = zoneClock(weekZone)(events.startAt)
  const weekCounts = await db
    .select({
      seriesId: sql<string>`${seriesRoot(sql`${events.seriesId}`, userId)}`,
      week: sql<string>`to_char(${local}::date - extract(dow from ${local})::int, ${WEEK_KEY_FORMAT})`,
      count: sql<number>`count(*)`.mapWith(Number),
      trackedCount: sql<number>`count(*) filter (where ${events.tracked})`.mapWith(Number),
    })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        sql`${events.seriesId} in ${seriesFamilyOf(seriesIds, userId)}`,
        eq(events.status, COMPLETED),
        isNotNull(events.startAt),
      ),
    )
    .groupBy(sql`1, 2`)
  return { weekCounts, weekZone }
}

/**
 * How many events each shown series lists: its sessions, then those added to
 * it. Each is grouped by the series it is under, so the walk up to the shown
 * one runs once a series.
 */
async function readSessionCounts(
  userId: string,
  seriesIds: readonly string[],
  now: Date,
): Promise<readonly SeriesSessionCount[]> {
  if (seriesIds.length === 0) return []
  const upcoming = stillUpcoming(now)
  const family = seriesFamilyOf(seriesIds, userId)
  const counts = {
    upcoming: sql<number>`count(*) filter (where ${upcoming})`.mapWith(Number),
    past: sql<number>`count(*) filter (where ${not(upcoming)})`.mapWith(Number),
  }
  const sessions = db
    .select({
      seriesId: sql<string>`${seriesRoot(sql`${events.seriesId}`, userId)}`,
      ...counts,
    })
    .from(events)
    .where(and(eq(events.userId, userId), sql`${events.seriesId} in ${family}`))
    .groupBy(events.seriesId)
  const added = db
    .select({
      seriesId: sql<string>`${seriesRoot(sql`${seriesMerges.targetSeriesId}`, userId)}`,
      ...counts,
    })
    .from(events)
    .innerJoin(seriesMergeEvents, eq(seriesMergeEvents.eventId, events.id))
    .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
    .where(and(eq(events.userId, userId), isNull(events.seriesId), addRecordsOf(family, userId)))
    .groupBy(seriesMerges.targetSeriesId)
  return (await Promise.all([sessions, added])).flat()
}

/**
 * The signed-in user's Events list in three groups — Upcoming one-offs,
 * Recurring series, and Past — each searched by title, filtered by type and
 * tracking, ordered and capped (`EVENTS_GROUP_LIMIT`) in SQL, with every
 * group's full count. Past's rows are read only when the view shows them
 * (`showsPast`). The Past type reads no Upcoming rows, but still the running
 * series: "Merge series" picks from them whatever the list shows.
 * `view.sort` = `name` puts each group A–Z by title first, ignoring case and
 * any leading emoji, punctuation or spaces.
 * Identity comes only from `auth()`, and every query carries the user's own
 * `user_id` predicate, each subquery over occurrences included, so no other
 * user's row can reach the page. `timeZone` buckets the series' completed
 * sessions into the viewer's weeks; nothing else depends on it.
 */
export async function getEventTable(
  view: EventsView,
  now: Date,
  timeZone: string,
): Promise<EventTableData> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return emptyData(timeZone)

  const titleFilter = (column: typeof events.title | typeof eventSeries.title): SQL | undefined =>
    view.q === '' ? undefined : ilike(column, containsPattern(view.q))
  const includeSeries = view.type !== 'one-off'
  const includeEvents = view.type !== 'repeating'
  const includeUpcoming = includeEvents && view.type !== 'past'
  // A series merged into another is shown only as that one (cybond-specs#57).
  const seriesWhere = and(
    eq(eventSeries.userId, userId),
    isNull(eventSeries.mergedIntoId),
    titleFilter(eventSeries.title),
    trackingCondition(eventSeries.tracked, view.tracking),
  )
  const eventWhere = and(
    eq(events.userId, userId),
    isNull(events.seriesId),
    // One added to a series is listed under it (cybond-specs#46).
    not(isAdded(userId)),
    titleFilter(events.title),
    trackingCondition(events.tracked, view.tracking),
  )

  // Each group's own date order with title breaking ties, or (sorted by name)
  // title first with that date order breaking ties. Sorted in SQL before the
  // cap, so every row the page shows past its first ones follows the same order.
  // By name, a leading emoji, punctuation or space does not count. The ICU
  // collation makes that, the case folding and the order the same whatever the
  // database's own locale: accented initials sort with their base letter.
  const titleKey = (column: typeof events.title | typeof eventSeries.title): SQL =>
    view.sort === 'name'
      ? sql`lower(regexp_replace(${column} collate "und-x-icu", '^[^[:alnum:]]+', ''))`
      : sql`lower(${column})`
  const byDateOrName = (date: SQL, title: SQL): readonly SQL[] =>
    view.sort === 'name' ? [title, date] : [date, title]

  const nowAt = sql`${now.toISOString()}::timestamptz`
  // Written with an explicit alias: drizzle renders a column inside a select
  // field unqualified, which would read `id` off `events`, not the series.
  // A series' occurrences include those kept by the series merged into it
  // (cybond-specs#57): each series of the family ("f") is probed on its own,
  // so every read is one (user_id, series_id, start_at) index row (#208).
  const family = sql`${outerSeriesFamily(userId)} as "f"("id")`
  const memberOccurrence = sql`from "events" as "e" where "e"."user_id" = ${userId} and "e"."series_id" = "f"."id"`
  // A series is still running with no end, an end ahead, or an occurrence
  // after now (a series whose `until` passed may still have one generated).
  const recurring = sql`(${eventSeries.until} is null or ${eventSeries.until} > ${nowAt} or exists (select 1 from ${family} where exists (select 1 ${memberOccurrence} and "e"."start_at" > ${nowAt})))`
  // A one-off is ahead while it is not done and not over: until it ends (its
  // start when it has no end), so a meeting under way, or an all-day to-do with
  // its end stored (the dialog stores one), stays until it ends. A timeless
  // to-do has no "past", so it stays here too.
  const upcoming = sql`(${events.status} <> ${COMPLETED} and (${events.startAt} is null or coalesce(${events.endAt}, ${events.startAt}) > ${nowAt}))`
  const nextStart = sql<Date | null>`(select min((select min("e"."start_at") ${memberOccurrence} and "e"."start_at" > ${nowAt})) from ${family})`
  // Read like `nextStart`: the first occurrence after now of each series of the family.
  const nextAllDayEnd = sql<Date | null>`(select case when "n"."all_day" then coalesce("n"."end_at", "n"."start_at") end from ${family} cross join lateral (select "e"."start_at", "e"."end_at", "e"."all_day" ${memberOccurrence} and "e"."start_at" > ${nowAt} order by "e"."start_at" limit 1) as "n" order by "n"."start_at" limit 1)`
  // A past series has nothing ahead, so its latest occurrence is its last one.
  const lastStart = sql<Date | null>`(select max((select max("e"."start_at") ${memberOccurrence})) from ${family})`

  const seriesCounts = (): Promise<{ recurring: number; past: number }[]> =>
    db
      .select({
        recurring: sql<number>`count(*) filter (where ${recurring})`
          .mapWith(Number)
          .as('recurring'),
        past: sql<number>`count(*) filter (where not ${recurring})`.mapWith(Number).as('past'),
      })
      .from(eventSeries)
      .where(seriesWhere)
  const eventCounts = (): Promise<{ upcoming: number; past: number }[]> =>
    db
      .select({
        upcoming: sql<number>`count(*) filter (where ${upcoming})`.mapWith(Number).as('upcoming'),
        past: sql<number>`count(*) filter (where not ${upcoming})`.mapWith(Number).as('past'),
      })
      .from(events)
      .where(eventWhere)
  const upcomingRows = (): Promise<EventRowDb[]> =>
    db
      .select(EVENT_ROW_COLUMNS)
      .from(events)
      .where(and(eventWhere, upcoming))
      .orderBy(
        ...byDateOrName(sql`${events.startAt} asc nulls last`, sql`${titleKey(events.title)} asc`),
        sql`${events.id} asc`,
      )
      .limit(EVENTS_GROUP_LIMIT)
  const recurringRows = (): Promise<Omit<SeriesTableEntry, 'kind'>[]> =>
    db
      .select({
        series: SERIES_ROW_COLUMNS,
        nextStart: nextStart.mapWith(events.startAt).as('next_start'),
        nextAllDayEnd: nextAllDayEnd.mapWith(events.endAt).as('next_all_day_end'),
      })
      .from(eventSeries)
      .where(and(seriesWhere, recurring))
      .orderBy(
        ...byDateOrName(sql`"next_start" asc nulls last`, sql`${titleKey(eventSeries.title)} asc`),
        sql`${eventSeries.id} asc`,
      )
      .limit(EVENTS_GROUP_LIMIT)

  const seriesKeys = () =>
    db
      .select({
        kind: sql<EventTableEntry['kind']>`'series'`.as('kind'),
        id: sql<string>`${eventSeries.id}`.as('id'),
        sortTitle: sql<string>`${titleKey(eventSeries.title)}`.as('sort_title'),
        pastAt: lastStart.as('past_at'),
      })
      .from(eventSeries)
      .where(and(seriesWhere, not(recurring)))
  const eventKeys = () =>
    db
      .select({
        kind: sql<EventTableEntry['kind']>`'event'`.as('kind'),
        id: sql<string>`${events.id}`.as('id'),
        sortTitle: sql<string>`${titleKey(events.title)}`.as('sort_title'),
        pastAt: sql<Date | null>`${events.startAt}`.as('past_at'),
      })
      .from(events)
      .where(and(eventWhere, not(upcoming)))
  // Most recent first, then those with no time; over output columns only,
  // which is all a union's ORDER BY takes. `id` keeps the order total.
  const pastOrder = [
    ...byDateOrName(sql`"past_at" desc nulls last`, sql`"sort_title" asc`),
    sql`"id" asc`,
  ]
  const pastKeys = (): Promise<{ kind: EventTableEntry['kind']; id: string }[]> => {
    if (!includeEvents)
      return seriesKeys()
        .orderBy(...pastOrder)
        .limit(EVENTS_GROUP_LIMIT)
    if (!includeSeries)
      return eventKeys()
        .orderBy(...pastOrder)
        .limit(EVENTS_GROUP_LIMIT)
    return unionAll(seriesKeys(), eventKeys())
      .orderBy(...pastOrder)
      .limit(EVENTS_GROUP_LIMIT)
  }

  const [seriesCount, eventCount, upcomingFound, recurringFound, pastFound] = await Promise.all([
    includeSeries ? seriesCounts() : [],
    includeEvents ? eventCounts() : [],
    includeUpcoming ? upcomingRows() : [],
    includeSeries ? recurringRows() : [],
    showsPast(view) ? pastKeys() : [],
  ])

  const pastSeriesIds = pastFound.filter((key) => key.kind === 'series').map((key) => key.id)
  const pastEventIds = pastFound.filter((key) => key.kind === 'event').map((key) => key.id)
  const shownSeriesIds = [...recurringFound.map((row) => row.series.id), ...pastSeriesIds]
  const [pastSeriesRows, pastEventRows, weeks, sessionCounts] = await Promise.all([
    pastSeriesIds.length === 0
      ? []
      : db
          .select(SERIES_ROW_COLUMNS)
          .from(eventSeries)
          .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, pastSeriesIds))),
    pastEventIds.length === 0
      ? []
      : db
          .select(EVENT_ROW_COLUMNS)
          .from(events)
          .where(and(eq(events.userId, userId), inArray(events.id, pastEventIds))),
    readWeekCounts(userId, shownSeriesIds, timeZone),
    readSessionCounts(userId, shownSeriesIds, now),
  ])

  const seriesById = new Map(pastSeriesRows.map((row) => [row.id, row]))
  const eventById = new Map(pastEventRows.map((row) => [row.id, row]))
  // A row deleted between the key query and these reads is simply skipped.
  const pastEntries = pastFound.flatMap((key): EventTableEntry[] => {
    if (key.kind === 'series') {
      const series = seriesById.get(key.id)
      return series ? [{ kind: 'series', series, nextStart: null, nextAllDayEnd: null }] : []
    }
    const event = eventById.get(key.id)
    return event ? [{ kind: 'event', event }] : []
  })

  return {
    upcoming: {
      entries: upcomingFound.map((event) => ({ kind: 'event', event })),
      count: includeUpcoming ? (eventCount[0]?.upcoming ?? 0) : 0,
    },
    recurring: {
      entries: recurringFound.map((row) => ({ kind: 'series', ...row })),
      count: seriesCount[0]?.recurring ?? 0,
    },
    past: {
      entries: pastEntries,
      count: (seriesCount[0]?.past ?? 0) + (eventCount[0]?.past ?? 0),
    },
    sessionCounts,
    ...weeks,
  }
}
