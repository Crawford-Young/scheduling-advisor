import { sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, seriesMergeEvents, seriesMerges } from '@/db/schema'
import { LISTED_ETAG, MERGED_ETAG } from '@/lib/google-import'

// A PLAIN module, never 'use server' and never client-reachable: it takes the
// caller's `userId` as an argument. Model: docs/agents/google-import.md.

/**
 * Links each session a series that is being deleted leaves behind to the day of
 * its Google master it stands for: `left` selects them on `events`. The merge
 * took them out of that master's series and only lists them, and its record goes
 * with the series, so without this a Restore, which imports the master again,
 * would make each of them a second time. A detached `instance` link is what an
 * adoption leaves too (#898): the row is the person's own, wherever they moved
 * it, and holds its day. A link the import had for the session takes it back,
 * detached. Neither carries `MERGED_ETAG`, so Restore leaves both. Run it while
 * the merge records are still there.
 */
export function keepListedDays(userId: string, left: SQL): BatchItem<'pg'> {
  const day = sql`(coalesce(${events.movedFromAt}, ${events.startAt}) - make_interval(mins => source.import_offset_min))`
  const suffix = sql`to_char(${day} at time zone 'UTC', case when ${events.allDay} then 'YYYYMMDD' else 'YYYYMMDD"T"HH24MISS"Z"' end)`
  return db.execute(sql`
    insert into ${googleEventLinks} as standing (user_id, calendar_id, google_event_id, recurring_event_id,
      original_start_at, kind, event_id, etag, state, ical_uid)
    select distinct on (${events.id}) master.user_id, master.calendar_id,
      master.google_event_id || '_' || ${suffix}, master.google_event_id, ${day},
      'instance', ${events.id}, ${LISTED_ETAG}, 'detached', master.ical_uid
    from ${events}
    join ${seriesMergeEvents} as listed on listed.event_id = ${events.id}
    join ${seriesMerges} as made on made.id = listed.merge_id and made.user_id = ${userId}
    join ${eventSeries} as source on source.id = listed.from_series_id and source.user_id = ${userId}
    join ${googleEventLinks} as master on master.series_id = source.id and master.user_id = ${userId}
      and master.kind = 'series' and master.etag = ${MERGED_ETAG}
    where ${events.userId} = ${userId} and ${events.startAt} is not null and ${left}
      and not exists (select 1 from ${googleEventLinks} as named where named.event_id = ${events.id})
    order by ${events.id}, made.id
    on conflict (user_id, calendar_id, google_event_id) do update
      set event_id = excluded.event_id, etag = excluded.etag, state = 'detached', updated_at = now()
      where standing.kind in ('instance', 'override') and standing.event_id is null`)
}
