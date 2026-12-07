// "All in series" (cybond-specs#26 part 2) moves every upcoming occurrence of
// a series by ONE wall-clock shift in the series' zone. This pure module moves
// the series' RULE the same way, so occurrences generated later (the 8-week
// window slides on every load) land where the moved ones did. No auth, no db:
// `updateSeriesOccurrences` (src/server/actions/event-bulk.ts) calls it.
import { addCalendarDays, wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

const SECONDS_PER_MINUTE = 60
const MINUTES_PER_DAY = 24 * 60
const DAYS_PER_WEEK = 7
const MIN_DURATION_MIN = 1
const DEFAULT_TIME_ZONE = 'UTC'

/** The rule fields of an `event_series` row. */
export interface SeriesRule {
  readonly freq: 'daily' | 'weekly' | 'monthly' | 'yearly'
  readonly weekdays: readonly number[] | null
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string | null
  readonly until: Date | null
}

/** One occurrence's move, as "All in series" applies it to every target. */
export interface OccurrenceMove {
  /** The wall-clock shift in the series' zone (`wallClockShiftSeconds`). */
  readonly shiftSeconds: number
  /** Every target's new length. */
  readonly lengthSeconds: number
}

/** The rule fields to write; date fields only when the move changes the day. */
export interface SeriesRulePatch {
  readonly startMinutes: number
  readonly durationMin: number
  readonly weekdays?: readonly number[]
  readonly until?: Date
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

// `until` moved by `days` local days, keeping its wall-clock time, so the
// moved occurrences end where the old ones did relative to it.
function shiftedUntil(until: Date, days: number, zone: string): Date {
  const wc = zonedWallClock(zone, until)
  const day = addCalendarDays(wc.year, wc.month, wc.day, days)
  return wallClockToUtc(
    zone,
    day.year,
    day.month,
    day.day,
    wc.hour,
    wc.minute,
    wc.second,
    until.getUTCMilliseconds(),
  )
}

/**
 * The series rule after "All in series" shifts its occurrences: the rule's
 * own start moved by the same wall-clock shift (so it stays right across a
 * DST change) and the new length. When the shift crosses midnight, a weekly
 * rule's weekdays wrap around the week by the same days, a daily rule needs
 * nothing, and `until` moves by the same days. A monthly or yearly rule
 * cannot follow a move to another day (the nth ordinal, month lengths and
 * leap years make any moved rule disagree with the moved occurrences), so
 * that returns `null` and the caller refuses the move.
 */
export function shiftSeriesRule(rule: SeriesRule, move: OccurrenceMove): SeriesRulePatch | null {
  const total = rule.startMinutes + Math.round(move.shiftSeconds / SECONDS_PER_MINUTE)
  const days = Math.floor(total / MINUTES_PER_DAY)
  const patch = {
    startMinutes: total - days * MINUTES_PER_DAY,
    durationMin: Math.max(MIN_DURATION_MIN, Math.round(move.lengthSeconds / SECONDS_PER_MINUTE)),
  }
  if (days === 0) return patch
  if (rule.freq === 'monthly' || rule.freq === 'yearly') return null
  return {
    ...patch,
    ...(rule.freq === 'weekly'
      ? { weekdays: rule.weekdays!.map((w) => mod(w + days, DAYS_PER_WEEK)).sort((a, b) => a - b) }
      : {}),
    ...(rule.until !== null
      ? { until: shiftedUntil(rule.until, days, rule.timeZone ?? DEFAULT_TIME_ZONE) }
      : {}),
  }
}
