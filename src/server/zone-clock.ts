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

/**
 * The wall clock of `zone` (read as UTC when nobody knows it,
 * `resolveViewerTimeZone`). Its offsets are looked up on use, since many saves
 * read no row's clock.
 */
export function zoneClock(zone: string): ZoneClock {
  return (at) => {
    const { bounds, offsets } = paramsOf(resolveViewerTimeZone(zone))
    return sql`((${at} at time zone 'UTC') + (${offsets}::int[])[width_bucket(${at}, ${bounds}::timestamptz[])] * interval '1 second')`
  }
}
