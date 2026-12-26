import { sql, type SQL } from 'drizzle-orm'
import { events, seriesMerges } from '@/db/schema'

// Events added to a series (cybond-specs#46, docs/agents/series-and-habits.md):
// one-off events listed under a series they are no session of. Their
// `events.series_id` stays null, so everything a series does to its sessions
// leaves them alone; what lists one is an event record of a `series_merges`
// row with `target_created` false, one such row per add. Pure SQL, every part
// bound to the caller's `user_id`. A record outlives its event's delete, so a
// reader always starts from `events`.

/** The add records under the series `seriesIds` selects (a subquery of ids). */
export function addRecordsOf(seriesIds: SQL, userId: string): SQL {
  return sql`(${seriesMerges.userId} = ${userId} and not ${seriesMerges.targetCreated} and ${seriesMerges.targetSeriesId} in ${seriesIds})`
}

function added(userId: string, target: SQL): SQL {
  return sql`(${events.seriesId} is null and ${events.userId} = ${userId} and ${events.id} in (select "a"."event_id" from "series_merge_events" as "a" join "series_merges" as "add" on "add"."id" = "a"."merge_id" where "add"."user_id" = ${userId} and not "add"."target_created"${target}))`
}

/** The events of the query on `events` added to one of the series `seriesIds` selects. */
export function addedTo(seriesIds: SQL, userId: string): SQL {
  return added(userId, sql` and "add"."target_series_id" in ${seriesIds}`)
}

/** The events of the query on `events` added to any series. */
export function isAdded(userId: string): SQL {
  return added(userId, sql``)
}
