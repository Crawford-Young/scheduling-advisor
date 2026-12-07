// "All in series" (cybond-specs#26 part 2) moves every upcoming occurrence of
// a series by ONE wall-clock shift in the series' zone. This pure module moves
// the series' RULE the same way, so occurrences generated later (the 8-week
// window slides on every load) land where the moved ones did. No auth, no db:
// `updateSeriesOccurrences` (src/server/actions/event-bulk.ts) calls it.
import {
  addCalendarDays,
  localWeekday,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'

const SECONDS_PER_MINUTE = 60
const MINUTES_PER_DAY = 24 * 60
const DAYS_PER_WEEK = 7
const MIN_DURATION_MIN = 1
// The monthly nth-weekday "last" sentinel, as in series-generation.ts.
const LAST_ORDINAL = -1
// The highest nth ordinal a rule stores; a fifth weekday is always the last.
const MAX_ORDINAL = 4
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
  /** The edited occurrence's new start: monthly and yearly rules follow its date. */
  readonly newStart: Date
}

/** The rule fields to write; date fields only when the move changes the day. */
export interface SeriesRulePatch {
  readonly startMinutes: number
  readonly durationMin: number
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
  readonly nthOrdinal?: number
  readonly nthWeekday?: number
  readonly month?: number
  readonly until?: Date
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

// The rule's own day fields after a move of `days` local days.
function shiftedDays(
  rule: SeriesRule,
  days: number,
  zone: string,
  newStart: Date,
): Partial<SeriesRulePatch> {
  const date = zonedWallClock(zone, newStart)
  switch (rule.freq) {
    case 'daily':
      return {}
    case 'weekly':
      return {
        weekdays: rule.weekdays!.map((w) => mod(w + days, DAYS_PER_WEEK)).sort((a, b) => a - b),
      }
    case 'monthly': {
      if (rule.dayOfMonth !== null) return { dayOfMonth: date.day }
      const ordinal = Math.ceil(date.day / DAYS_PER_WEEK)
      return {
        nthWeekday: localWeekday(date.year, date.month, date.day),
        nthOrdinal:
          rule.nthOrdinal === LAST_ORDINAL || ordinal > MAX_ORDINAL ? LAST_ORDINAL : ordinal,
      }
    }
    case 'yearly':
      return { month: date.month + 1, dayOfMonth: date.day }
  }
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
 * DST change), the new length, and — when the shift crosses midnight — its
 * days: weekly weekdays move by the same number of days (Saturday wraps to
 * Sunday), monthly and yearly rules follow the moved occurrence's date in the
 * series' zone, daily needs nothing, and `until` moves by the same days.
 */
export function shiftSeriesRule(rule: SeriesRule, move: OccurrenceMove): SeriesRulePatch {
  const zone = rule.timeZone ?? DEFAULT_TIME_ZONE
  const total = rule.startMinutes + Math.round(move.shiftSeconds / SECONDS_PER_MINUTE)
  const days = Math.floor(total / MINUTES_PER_DAY)
  const patch = {
    startMinutes: total - days * MINUTES_PER_DAY,
    durationMin: Math.max(MIN_DURATION_MIN, Math.round(move.lengthSeconds / SECONDS_PER_MINUTE)),
  }
  if (days === 0) return patch
  return {
    ...patch,
    ...shiftedDays(rule, days, zone, move.newStart),
    ...(rule.until !== null ? { until: shiftedUntil(rule.until, days, zone) } : {}),
  }
}
