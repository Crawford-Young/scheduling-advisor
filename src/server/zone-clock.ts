// Plain module — deliberately NO 'use server' directive. A stored zone may be a
// name Postgres was built without, an offset, or none at all, so a query using
// this clock is sent none: the offsets are worked out here and sent as numbers.
import { sql, type Column, type SQL } from 'drizzle-orm'
import { zoneOffsets } from '@/lib/series-generation'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'

/**
 * How far either side of `now` a clock knows a zone's changes. A start beyond
 * ten years keeps the nearest known offset of the zone.
 */
const ZONE_CLOCK_SPAN_MS = 10 * 365 * 24 * 60 * 60 * 1000

/** The wall clock of one zone for the instant `at`, a plain `timestamp` (null stays null). */
export type ZoneClock = (at: Column | SQL) => SQL

/** The wall clock of `zone` (read as UTC when nobody knows it, `resolveViewerTimeZone`). */
export function zoneClock(zone: string, now: Date): ZoneClock {
  const { from, seconds } = zoneOffsets(
    resolveViewerTimeZone(zone),
    now.getTime() - ZONE_CLOCK_SPAN_MS,
    now.getTime() + ZONE_CLOCK_SPAN_MS,
  )
  const changes = from.slice(1).map((at) => new Date(at).toISOString())
  const bounds = `{${['-infinity', ...changes].join()}}`
  const offsets = `{${seconds.join()}}`
  return (at) =>
    sql`((${at} at time zone 'UTC') + (${offsets}::int[])[width_bucket(${at}, ${bounds}::timestamptz[])] * interval '1 second')`
}
