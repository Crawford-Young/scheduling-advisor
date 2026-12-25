// Plain module — deliberately NO 'use server' directive. A stored zone may be a
// name Postgres was built without, an offset, or none at all, so a query using
// this clock is sent none: the offsets are worked out here and sent as numbers.
import { sql, type Column, type SQL } from 'drizzle-orm'
import { zoneOffsets } from '@/lib/series-generation'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'

const YEAR_MS = 365 * 24 * 60 * 60 * 1000
/**
 * How far from `now` a clock knows a zone's changes: further ahead, where saves
 * write sessions. A start outside keeps the nearest known offset of the zone.
 */
const ZONE_CLOCK_BACK_MS = 10 * YEAR_MS
const ZONE_CLOCK_AHEAD_MS = 50 * YEAR_MS

/** The wall clock of one zone for the instant `at`, a plain `timestamp` (null stays null). */
export type ZoneClock = (at: Column | SQL) => SQL

interface ClockParams {
  readonly bounds: string
  readonly offsets: string
}

/** The zone's changes and the offset from each, as two Postgres array literals. */
function clockParams(zone: string, now: Date): ClockParams {
  const { from, seconds } = zoneOffsets(
    resolveViewerTimeZone(zone),
    now.getTime() - ZONE_CLOCK_BACK_MS,
    now.getTime() + ZONE_CLOCK_AHEAD_MS,
  )
  const changes = from.slice(1).map((at) => new Date(at).toISOString())
  return { bounds: `{${['-infinity', ...changes].join()}}`, offsets: `{${seconds.join()}}` }
}

/**
 * The wall clock of `zone` (read as UTC when nobody knows it,
 * `resolveViewerTimeZone`). Its offsets are worked out on the first use, since
 * many saves read no row's clock.
 */
export function zoneClock(zone: string, now: Date): ZoneClock {
  let known: ClockParams | undefined
  return (at) => {
    known ??= clockParams(zone, now)
    const { bounds, offsets } = known
    return sql`((${at} at time zone 'UTC') + (${offsets}::int[])[width_bucket(${at}, ${bounds}::timestamptz[])] * interval '1 second')`
  }
}
