// "All in series" (cybond-specs#26 part 2) moves every upcoming occurrence of
// a series by ONE wall-clock shift in the series' zone. This pure module moves
// the series' RULE the same way, so occurrences generated later (the 8-week
// window slides on every load) land where the moved ones did. No auth, no db:
// `updateSeriesOccurrences` (src/server/actions/event-bulk.ts) calls it.
import {
  MAX_START_MINUTES,
  MIN_START_MINUTES,
  type DayVariant,
  type SeriesSlot,
} from '@/lib/schemas/series-variants'
import {
  DEFAULT_TIME_ZONE,
  addCalendarDays,
  wallClockToUtc,
  zonedWallClock,
} from '@/lib/series-generation'
import { daySlots, ownsAField, type StartAndLength } from '@/lib/series-slots'

const SECONDS_PER_MINUTE = 60
const MINUTES_PER_DAY = 24 * 60
const DAYS_PER_WEEK = 7
const MIN_DURATION_MIN = 1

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
  /** The edited occurrence's new length: every target's on a length change, not a plain move. */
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
 * that returns `null` and the caller refuses the move. With `keepLengths` (a
 * plain move: every row keeps its own length) the rule's length stays too.
 */
export function shiftSeriesRule(
  rule: SeriesRule,
  move: OccurrenceMove,
  keepLengths: boolean,
): SeriesRulePatch | null {
  const total = rule.startMinutes + Math.round(move.shiftSeconds / SECONDS_PER_MINUTE)
  const days = Math.floor(total / MINUTES_PER_DAY)
  const patch = {
    startMinutes: total - days * MINUTES_PER_DAY,
    durationMin: keepLengths
      ? rule.durationMin
      : Math.max(MIN_DURATION_MIN, Math.round(move.lengthSeconds / SECONDS_PER_MINUTE)),
  }
  if (days === 0) return patch
  if (rule.freq === 'monthly' || rule.freq === 'yearly') return null
  return {
    ...patch,
    // A weekly row with no stored days has none to move: leave them unset.
    ...(rule.freq === 'weekly' && rule.weekdays !== null
      ? { weekdays: rule.weekdays.map((w) => mod(w + days, DAYS_PER_WEEK)).sort((a, b) => a - b) }
      : {}),
    ...(rule.until !== null
      ? { until: shiftedUntil(rule.until, days, rule.timeZone ?? DEFAULT_TIME_ZONE) }
      : {}),
  }
}

/** A series rule with its per-weekday variants (cybond-specs#46). */
export interface VariantRule extends SeriesRule {
  readonly dayVariants: readonly DayVariant[]
  readonly slots: readonly SeriesSlot[]
}

/** A variant series' rule fields to write: never its days, which a move here cannot change. */
export interface VariantRulePatch {
  readonly startMinutes: number
  readonly durationMin: number
  readonly dayVariants: readonly DayVariant[]
  readonly slots: readonly SeriesSlot[]
}

function onItsDay(startMinutes: number): boolean {
  return startMinutes >= MIN_START_MINUTES && startMinutes <= MAX_START_MINUTES
}

/**
 * The rule of a series with day variants after "All in series" shifts its
 * occurrences (cybond-specs#46): the series' start and every variant's own
 * start move by the same minutes. With `keepLengths` (a plain move: the edited
 * occurrence kept its length) every row keeps its own length, so the series'
 * and the variants' lengths stay; otherwise the new length is the series' and
 * every variant's own length goes (a variant left naming only its weekday goes
 * too). A move that takes any variant's start, or the series' while some rule
 * weekday reads it, to another day is `null`: each weekday's rows would land
 * on another weekday, under another weekday's variant, so the caller refuses
 * it. When every rule weekday has its own start the series' start is read by
 * no row, so it never blocks; it still moves with the shift but clamps to the
 * day, which keeps it a valid fallback for a weekday added later and for
 * generation (the schema bounds it to the day). Every extra time of the day
 * moves and is refused the same way (cybond-specs#58), so no two can meet.
 */
export function shiftVariantRule(
  rule: VariantRule,
  move: OccurrenceMove,
  keepLengths: boolean,
): VariantRulePatch | null {
  const minutes = Math.round(move.shiftSeconds / SECONDS_PER_MINUTE)
  const variantStarts = rule.dayVariants.flatMap((v) => v.startMinutes ?? [])
  if (!variantStarts.every((start) => onItsDay(start + minutes))) return null
  const days = rule.weekdays ?? Array.from({ length: DAYS_PER_WEEK }, (_, day) => day)
  const read = days.flatMap((day) => daySlots({ ...rule, title: '' }, day))
  if (!read.every(({ startMinutes }) => onItsDay(startMinutes + minutes))) return null
  const durationMin = Math.max(
    MIN_DURATION_MIN,
    Math.round(move.lengthSeconds / SECONDS_PER_MINUTE),
  )
  const moved = <T extends StartAndLength>(time: T): T => ({
    ...time,
    startMinutes: Math.min(
      MAX_START_MINUTES,
      Math.max(MIN_START_MINUTES, time.startMinutes + minutes),
    ),
    ...(keepLengths ? {} : { durationMin }),
  })
  const dayVariants = rule.dayVariants.flatMap((stored) => {
    const variant: DayVariant = { ...stored }
    if (stored.startMinutes !== undefined) variant.startMinutes = stored.startMinutes + minutes
    if (keepLengths) return [variant]
    delete variant.durationMin
    return ownsAField(variant) ? [variant] : []
  })
  const { startMinutes: start, durationMin: length } = moved({
    startMinutes: rule.startMinutes,
    durationMin: rule.durationMin,
  })
  return {
    startMinutes: start,
    durationMin: length,
    slots: rule.slots.map(moved),
    dayVariants,
  }
}
