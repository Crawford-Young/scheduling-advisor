// Which Google series and day an imported session came from (cybond-specs#90).
// The one definition the stamp on new rows, a delete's record and every reader
// share; the fills of migration 0072 say the same in SQL
// (tests/integration/import-origin.pg.test.ts compares them). The marks never
// leave the server: docs/agents/google-import.md.
import type { events, eventSeries } from '@/db/schema'
import { atRuleTime } from '@/lib/google-rrule'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

const DEFAULT_TIME_ZONE = 'UTC'
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const MS_PER_DAY = 86_400_000
/** What "this and following" adds to the id of each later part of a series. */
const LATER_PARTS = /(_R[0-9]{8}(T[0-9]{6}Z?)?)+$/
const ISO_DAY_LENGTH = 10

/** What the day of an imported series' session is read from. */
export type ImportOriginSeries = Pick<
  (typeof eventSeries)['$inferSelect'],
  'importFrom' | 'importSkips' | 'timeZone' | 'startMinutes' | 'startsAt' | 'importOffsetMin'
>

/** The marks a session carries: null, not from an import. */
export type ImportStamp = Pick<(typeof events)['$inferSelect'], 'importKeys' | 'importDay'>

/** Google's id less any later part's ending: one key for every part of a cut series. */
export function importKey(googleEventId: string): string {
  return googleEventId.replace(LATER_PARTS, '')
}

/** The local day of `at` in `timeZone` (UTC when null), as YYYY-MM-DD. */
export function googleDay(at: Date, timeZone: string | null): string {
  const { year, month, day } = zonedWallClock(timeZone ?? DEFAULT_TIME_ZONE, at)
  return isoDay(Date.UTC(year, month, day))
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, ISO_DAY_LENGTH)
}

/** How a day the person deleted is kept in `event_series.import_skips`. */
export function importSkip(day: string, key: string): string {
  return `${day} ${key}`
}

/**
 * Google's own start in minutes from the midnight its day began at, so below
 * zero or past a day's end where "All in series" moved it over midnight. A rule
 * edit in Cybond gives the rule another time and leaves the first start, which
 * tells then.
 */
function googleMinutes(series: ImportOriginSeries): number {
  const { startsAt, startMinutes, importOffsetMin } = series
  if (importOffsetMin === 0) return startMinutes
  const zone = series.timeZone ?? DEFAULT_TIME_ZONE
  if (startsAt === null || atRuleTime(startsAt, zone, startMinutes)) {
    return startMinutes - importOffsetMin
  }
  const first = zonedWallClock(zone, startsAt)
  return first.hour * MINUTES_PER_HOUR + first.minute - importOffsetMin
}

const keysOf = (from: NonNullable<ImportOriginSeries['importFrom']>): string[] =>
  from.flatMap(({ key }) => (key === null ? [] : [key]))

/** The marks of the session `series`' rule puts at `at`. */
export function importStamp(series: ImportOriginSeries, at: Date): ImportStamp {
  if (series.importFrom === null) return { importKeys: null, importDay: null }
  const importKeys = keysOf(series.importFrom)
  if (importKeys.length === 0) return { importKeys, importDay: null }
  const days = Math.floor(googleMinutes(series) / MINUTES_PER_DAY)
  const day = Date.parse(googleDay(at, series.timeZone)) + days * MS_PER_DAY
  return { importKeys, importDay: isoDay(day) }
}

/** Whether the person deleted the Google day the session at `at` stands for. */
export function isSkippedDay(series: ImportOriginSeries, at: Date): boolean {
  if (series.importSkips === null || series.importSkips.length === 0) return false
  const { importKeys, importDay } = importStamp(series, at)
  if (importDay === null) return false
  return importKeys!.every((key) => series.importSkips!.includes(importSkip(importDay, key)))
}

/**
 * The deleted days of `series` once Google gives it `timeZone`. A session near
 * midnight stands on another day there, so which one was deleted is no longer
 * certain: that day is dropped, and its session comes back.
 */
export function changedZoneSkips(
  series: ImportOriginSeries,
  timeZone: string | null,
): string[] | null {
  const zone = series.timeZone ?? DEFAULT_TIME_ZONE
  if (series.importSkips === null || zone === (timeZone ?? DEFAULT_TIME_ZONE))
    return series.importSkips
  const minutes = ((googleMinutes(series) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return series.importSkips.filter((skip) => {
    const day = skip.slice(0, ISO_DAY_LENGTH)
    const date = new Date(day)
    const at = wallClockToUtc(
      zone,
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      Math.floor(minutes / MINUTES_PER_HOUR),
      minutes % MINUTES_PER_HOUR,
      0,
      0,
    )
    return googleDay(at, timeZone) === day
  })
}
