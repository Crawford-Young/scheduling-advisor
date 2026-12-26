import { isNull, or, sql, type SQL } from 'drizzle-orm'
import { events } from '@/db/schema'

// Series merges (cybond-specs#57): a merged-away series keeps its past events
// and check-ins, and reads roll them up through `merged_into_id` to the series
// it was merged into. A merged series can itself be merged later, so the walk
// is recursive. Every step binds the caller's `user_id`, so no other user's
// series joins a family. `union` (not `union all`) ends the walk on a cycle,
// which no merge writes.

/**
 * A subquery of the ids `roots` selects (a `select` of one id column) and of
 * every series merged into them, at any depth.
 */
export function seriesFamily(roots: SQL, userId: string): SQL {
  return sql`(with recursive "family"("id") as (${roots} union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = ${userId}) select "family"."id" from "family")`
}

/** The family of the series row in the enclosing query on `event_series`. */
export function outerSeriesFamily(userId: string): SQL {
  return seriesFamily(sql`select "event_series"."id"`, userId)
}

/** The family of each of `seriesIds`, the user's own. */
export function seriesFamilyOf(seriesIds: readonly string[], userId: string): SQL {
  return seriesFamily(
    sql`select "r"."id" from "event_series" as "r" where "r"."user_id" = ${userId} and "r"."id" in ${seriesIds}`,
    userId,
  )
}

/**
 * The series `seriesId` was merged up into, at any depth (itself when never
 * merged); null for a series that is not the user's.
 */
export function seriesRoot(seriesId: SQL, userId: string): SQL {
  return sql`(with recursive "up"("id", "parent") as (select "s"."id", "s"."merged_into_id" from "event_series" as "s" where "s"."id" = ${seriesId} and "s"."user_id" = ${userId} union select "s"."id", "s"."merged_into_id" from "event_series" as "s" join "up" on "s"."id" = "up"."parent" where "s"."user_id" = ${userId}) select "up"."id" from "up" where "up"."parent" is null)`
}

/**
 * A series' session still "upcoming" at `now`: not over yet (it ends after
 * now, or starts after now with no end, so one under way counts), or with no
 * time. The expanded series on the Events page and its row's count share it.
 */
export function stillUpcoming(now: Date): SQL {
  return or(
    sql`coalesce(${events.endAt}, ${events.startAt}) > ${now.toISOString()}::timestamptz`,
    isNull(events.startAt),
  )!
}
