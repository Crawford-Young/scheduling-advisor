// Plain module — deliberately NO 'use server' directive. A stored zone may be a
// name Postgres was built without, an offset, or none at all, so a query using
// this clock is sent none: the offsets are worked out here and sent as numbers.
import { sql, type Column, type SQL } from 'drizzle-orm'
import { zoneOffsets } from '@/lib/series-generation'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'

/**
 * The years a clock knows a zone's changes in. A start outside keeps the nearest
 * known offset of the zone.
 */
const ZONE_CLOCK_FROM_MS = Date.UTC(2000, 0)
const ZONE_CLOCK_UNTIL_MS = Date.UTC(2101, 0)

/** The wall clock of one zone for the instant `at`, a plain `timestamp` (null stays null). */
export type ZoneClock = (at: Column | SQL) => SQL

interface ClockParams {
  readonly bounds: string
  readonly offsets: string
}

/** A change falls on a whole minute, so its seconds stay out of the params. */
const MINUTE_LENGTH = 'YYYY-MM-DDTHH:MM'.length

/** The zone's changes and the offset from each, as two Postgres array literals. */
function clockParams(zone: string): ClockParams {
  const { from, seconds } = zoneOffsets(zone, ZONE_CLOCK_FROM_MS, ZONE_CLOCK_UNTIL_MS)
  const changes = from
    .slice(1)
    .map((at) => `${new Date(at).toISOString().slice(0, MINUTE_LENGTH)}Z`)
  return { bounds: `{${['-infinity', ...changes].join()}}`, offsets: `{${seconds.join()}}` }
}

/** Working out a century of offsets takes a while, and they never change: kept per zone. */
const knownZones = new Map<string, ClockParams>()

function paramsOf(zone: string): ClockParams {
  const known = knownZones.get(zone) ?? clockParams(zone)
  knownZones.set(zone, known)
  return known
}

/** The wall clock of `at` from a zone's offsets and the instants they start at. */
function wallClockOf(at: Column | SQL, offsets: SQL, bounds: SQL): SQL {
  return sql`((${at} at time zone 'UTC') + ${offsets}[width_bucket(${at}, ${bounds})] * interval '1 second')`
}

/**
 * The wall clock of `zone` (read as UTC when nobody knows it,
 * `resolveViewerTimeZone`). Its offsets are looked up on use, since many saves
 * read no row's clock.
 */
export function zoneClock(zone: string): ZoneClock {
  return (at) => {
    const { bounds, offsets } = paramsOf(resolveViewerTimeZone(zone))
    return wallClockOf(at, sql`(${offsets}::int[])`, sql`${bounds}::timestamptz[]`)
  }
}

/**
 * A wall clock of one zone (a plain `timestamp`) as an instant; null stays null.
 * `keepDay` is for a start, whose day a clock change must not move (#579).
 */
export type ZoneInstant = (wall: SQL, keepDay: boolean) => SQL

/**
 * `zoneClock` the other way, resolved the way generation's `wallClockToUtc`
 * resolves a slot (ends #435, starts #555). `e` is the wall clock read on the
 * offset in force 24 hours earlier and `l` on the one 24 hours later: a repeated
 * time takes the earlier of the readings that show it. A skipped time (neither
 * does) takes `t`, the change both stand either side of, or, with `keepDay`, when
 * that is the next day, `l` (the time moved back by the gap's length) if that is
 * still on its own day.
 */
export function zoneInstant(zone: string): ZoneInstant {
  // The arrays are sent once, as columns of the innermost row. Each subquery ends
  // `OFFSET 0`: flattened, the planner copies the arrays into every use of them.
  const offs = sql`offs`
  const bnds = sql`bnds`
  const clock = (at: SQL): SQL => wallClockOf(at, offs, bnds)
  const day = sql`interval '24 hours'`
  const reading = (probe: SQL): SQL =>
    sql`((w - offs[width_bucket(${probe}, bnds)] * interval '1 second') at time zone 'UTC')`
  return (wall, keepDay) => {
    const { bounds, offsets } = paramsOf(resolveViewerTimeZone(zone))
    return sql`(SELECT CASE
    WHEN ${clock(sql`e`)} = w OR ${clock(sql`l`)} = w
      THEN LEAST(CASE WHEN ${clock(sql`e`)} = w THEN e END, CASE WHEN ${clock(sql`l`)} = w THEN l END)
    ELSE (
      SELECT CASE
        WHEN keep_day AND (${clock(sql`t`)})::date > w::date AND (${clock(sql`l`)})::date = w::date
          THEN l
        ELSE t
      END
      FROM (SELECT bnds[width_bucket(e, bnds)] AS t) AS gap
    )
  END FROM (
    SELECT w, keep_day, offs, bnds,
      ${reading(sql`(w at time zone 'UTC') - ${day}`)} AS e,
      ${reading(sql`(w at time zone 'UTC') + ${day}`)} AS l
    FROM (
      SELECT ${wall} AS w, ${keepDay}::boolean AS keep_day,
        ${offsets}::int[] AS offs, ${bounds}::timestamptz[] AS bnds
      OFFSET 0
    ) AS asked
    OFFSET 0
  ) AS readings)`
  }
}
