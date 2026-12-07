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
const MIN_DAY_OF_MONTH = 1
const MAX_DAY_OF_MONTH = 31
// A non-leap year to do a yearly rule's date arithmetic in: three years of four
// have no Feb 29, and generation clamps a stored Feb 29 to Feb 28 in them.
const NON_LEAP_YEAR = 2001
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
  readonly dayOfMonth?: number
  readonly nthWeekday?: number
  readonly month?: number
  readonly until?: Date
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

// A stored yearly (1-based month, day) moved by `days` calendar days. A day
// past the month's end (Feb 29, Apr 31) is read as its last day first, as
// generation clamps it, so it moves from where its occurrences really are.
function shiftedMonthDay(
  month: number,
  dayOfMonth: number,
  days: number,
): { month: number; dayOfMonth: number } {
  const lastDay = new Date(Date.UTC(NON_LEAP_YEAR, month, 0)).getUTCDate()
  const date = addCalendarDays(NON_LEAP_YEAR, month - 1, Math.min(dayOfMonth, lastDay), days)
  return { month: date.month + 1, dayOfMonth: date.day }
}

// The STORED rule's day fields moved by `days` local days. Never read from
// the edited occurrence's date: a 31st edited on Feb 28 or a 2nd Tuesday that
// fell on the 14th would give the rule the wrong day.
function shiftedDays(rule: SeriesRule, days: number): Partial<SeriesRulePatch> {
  switch (rule.freq) {
    case 'daily':
      return {}
    case 'weekly':
      return {
        weekdays: rule.weekdays!.map((w) => mod(w + days, DAYS_PER_WEEK)).sort((a, b) => a - b),
      }
    case 'monthly':
      // A day of month moves within 1–31: a move past either end clamps, since
      // a monthly rule cannot name "the day before the 1st".
      if (rule.dayOfMonth !== null) {
        return {
          dayOfMonth: Math.min(
            MAX_DAY_OF_MONTH,
            Math.max(MIN_DAY_OF_MONTH, rule.dayOfMonth + days),
          ),
        }
      }
      // "2nd Tuesday" a day later is "2nd Wednesday": the ordinal stays.
      return { nthWeekday: mod(rule.nthWeekday! + days, DAYS_PER_WEEK) }
    case 'yearly':
      return shiftedMonthDay(rule.month!, rule.dayOfMonth!, days)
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
 * stored days moved by the same number of days: weekly weekdays and a monthly
 * nth weekday wrap around the week (the ordinal stays), a monthly day of month
 * clamps to 1–31, a yearly month and day move as a calendar date, daily needs
 * nothing, and `until` moves by the same days.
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
    ...shiftedDays(rule, days),
    ...(rule.until !== null ? { until: shiftedUntil(rule.until, days, zone) } : {}),
  }
}
