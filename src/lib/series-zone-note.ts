import { DEFAULT_TIME_ZONE, zonedWallClock } from '@/lib/series-generation'

/** What the clock of `timeZone` shows at `at`; null for a zone this runtime can't read. */
function wallClockOf(timeZone: string, at: Date): string | null {
  try {
    return JSON.stringify(zonedWallClock(timeZone, at))
  } catch {
    return null
  }
}

/**
 * The words that say a series' times are on another clock than the viewer's
 * ("Los Angeles time"); null when both zones show the same clock at `at`, or
 * when one can't be read. A series with no zone is on UTC.
 */
export function seriesZoneNote(
  seriesZone: string | null,
  viewerZone: string,
  at: Date,
): string | null {
  const zone = seriesZone ?? DEFAULT_TIME_ZONE
  const seriesClock = wallClockOf(zone, at)
  const viewerClock = wallClockOf(viewerZone, at)
  if (seriesClock === null || viewerClock === null || seriesClock === viewerClock) return null
  const city = zone.slice(zone.lastIndexOf('/') + 1).replaceAll('_', ' ')
  return `${city} time`
}
