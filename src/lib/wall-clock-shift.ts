import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import type { OccurrenceMove } from '@/lib/series-rule-shift'
import { variantAt } from '@/lib/series-slots'
import type { WallClockSlot } from '@/lib/wall-clock-slot'

const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MS_PER_MINUTE = 60 * MS_PER_SECOND
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const MS_PER_DAY = MINUTES_PER_DAY * MS_PER_MINUTE

// The wall clock of `instant` in `timeZone`, read as if it were UTC: a pure
// calendar-and-time number that two readings can be subtracted on.
function wallClockMs(timeZone: string, instant: Date): number {
  const wc = zonedWallClock(timeZone, instant)
  return Date.UTC(wc.year, wc.month, wc.day, wc.hour, wc.minute, wc.second)
}

/**
 * How far the wall clock in `timeZone` moves from `from` to `to`, in seconds
 * (cybond-specs#26 part 2). A move from Saturday 9:00 to Sunday 9:00 is one day
 * even across a DST change, so "All in series" can shift each occurrence by
 * the same wall-clock amount (Postgres: `(start AT TIME ZONE tz) + interval`).
 */
export function wallClockShiftSeconds(timeZone: string, from: Date, to: Date): number {
  return (wallClockMs(timeZone, to) - wallClockMs(timeZone, from)) / MS_PER_SECOND
}

/** The zone a series with none is moved in, as "All in series" moves it. */
const DEFAULT_SERIES_TIME_ZONE = 'UTC'

/** What `movedSeriesSlot`, `movedSeriesStarts` and `seriesOccurrenceStarts` read of a series. */
export interface MovedSeries {
  readonly timeZone: string | null
  /** The rule's start, in minutes after local midnight, as moved. */
  readonly startMinutes: number
  /** Minutes "All in series" moved the series since Google last wrote it (#474). */
  readonly importOffsetMin: number
  /**
   * The series' weekday variants (#854): a weekday with a `startMinutes` of its
   * own generates there, so a slot moved onto it maps to that time. Google's
   * slot is the series' own time, so a variant of another time a day never
   * counts (cybond-specs#58).
   */
  readonly dayVariants?: readonly {
    readonly weekday: number
    readonly slot?: number
    readonly startMinutes?: number
  }[]
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m
}

// A wall clock (as UTC ms) to an instant as generation resolves it
// (`wallClockToUtc`): a skipped time at the gap's end when the gap is mid-day,
// moved back by the gap's length when it ends the day (Nuuk, #150), a repeated one first.
function generationInstant(timeZone: string, wall: number): Date {
  const at = new Date(wall)
  return wallClockToUtc(
    timeZone,
    at.getUTCFullYear(),
    at.getUTCMonth(),
    at.getUTCDate(),
    at.getUTCHours(),
    at.getUTCMinutes(),
    at.getUTCSeconds(),
    at.getUTCMilliseconds(),
  )
}

// The offset (ms) of `timeZone` at `instant`: its wall clock minus the instant.
function offsetMs(timeZone: string, instant: number): number {
  const whole = Math.floor(instant / MS_PER_SECOND) * MS_PER_SECOND
  return wallClockMs(timeZone, new Date(whole)) - whole
}

// A wall clock (as UTC ms) to an instant as Postgres' `timestamp AT TIME ZONE`
// resolves it, where "All in series" moved a row before #555: a repeated time on
// the offset after the change (the second, standard one), a skipped time on the
// offset before it (an hour later). The offsets a day either side stand for
// the two sides of a change.
function postgresInstant(timeZone: string, wall: number): Date {
  const before = offsetMs(timeZone, wall - MS_PER_DAY)
  const after = offsetMs(timeZone, wall + MS_PER_DAY)
  const readings = [wall - before, wall - after].filter(
    (instant) => wall - instant === offsetMs(timeZone, instant),
  )
  return new Date(readings.length > 0 ? Math.max(...readings) : wall - before)
}

// The wall clock (as UTC ms) Google's `slot` stands for: the rule's own time
// before the moves when that resolves to the slot on its day (a 02:30 rule
// stands at 03:00 on a spring-forward day, #497), else the slot's own.
interface RuleWall {
  readonly wall: number
  readonly onRule: boolean
}

function ruleWall(timeZone: string, series: MovedSeries, slot: Date): RuleWall {
  const own = wallClockMs(timeZone, slot) + slot.getUTCMilliseconds()
  const ruleMinutes = mod(series.startMinutes - series.importOffsetMin, MINUTES_PER_DAY)
  const rule = own - mod(own, MS_PER_DAY) + ruleMinutes * MS_PER_MINUTE
  const onRule = generationInstant(timeZone, rule).getTime() === slot.getTime()
  return { wall: onRule ? rule : own, onRule }
}

// The wall clock (as UTC ms) the moved `wall` stands at: the series' start on
// its day, or, when that weekday's variant has a start of its own, that start (#854).
function withVariantStart(series: MovedSeries, moved: number): number {
  const day = moved - mod(moved, MS_PER_DAY)
  const weekday = new Date(day).getUTCDay()
  const own = variantAt(series.dayVariants ?? [], weekday, BASE_SLOT)?.startMinutes
  return own === undefined ? moved : day + own * MS_PER_MINUTE
}

/**
 * Where a slot in Google's frame (an imported series' EXDATE, or the original
 * start of a cancelled or overridden instance) stands on a series moved in
 * Cybond since: where the moved rule generates it (#474, #497). Its wall clock
 * (the rule's own time, even inside a spring-forward gap) moved by the
 * series' `importOffsetMin`, resolved as generation resolves a slot, in the
 * series' zone (UTC when it has none). Saturday 06:00 EST plus a day is Sunday
 * 06:00 EDT, 23 real hours later. The skipped slots (#474) read it here: they
 * keep generation off a slot. A slot on the rule's time that moves onto a weekday
 * whose variant has its own start lands at that start (#854).
 */
export function movedSeriesSlot(series: MovedSeries, slot: Date): Date {
  const variantStarts = series.dayVariants?.some(
    ({ slot = BASE_SLOT, startMinutes }) => slot === BASE_SLOT && startMinutes !== undefined,
  )
  if (series.importOffsetMin === 0 && !variantStarts) return slot
  const timeZone = series.timeZone ?? DEFAULT_SERIES_TIME_ZONE
  const shift = series.importOffsetMin * MS_PER_MINUTE
  const { wall, onRule } = ruleWall(timeZone, series, slot)
  const moved = wall + shift
  return generationInstant(timeZone, onRule ? withVariantStart(series, moved) : moved)
}

/**
 * Every instant the occurrence of Google's `slot` can stand at on a series
 * moved in Cybond since, for a cancellation's or an override's match (#496):
 * where the moved rule generates it (`movedSeriesSlot`, where the move's SQL
 * puts every row but the edited one since #561), then, each when it differs
 * from those before, the row's own wall clock moved and resolved as generation
 * does (03:00 for a 02:30 rule on a spring-forward day: where the SQL puts the
 * edited row, and put every row between #555 and #561,
 * src/server/core/series-edit.ts), and where a move before #555 put it, which
 * resolved it as Postgres does: a repeated time as standard (the second), a
 * skipped one an hour later (#504). It is the offset applied once:
 * a row an earlier move put in a skipped or repeated hour and a later move
 * moved again can sit elsewhere (#435).
 */
export function movedSeriesStarts(series: MovedSeries, slot: Date): Date[] {
  const generated = movedSeriesSlot(series, slot)
  if (series.importOffsetMin === 0) return [generated]
  const timeZone = series.timeZone ?? DEFAULT_SERIES_TIME_ZONE
  const wall =
    wallClockMs(timeZone, slot) + slot.getUTCMilliseconds() + series.importOffsetMin * MS_PER_MINUTE
  const starts = [generated]
  for (const moved of [generationInstant(timeZone, wall), postgresInstant(timeZone, wall)]) {
    if (!starts.some((start) => start.getTime() === moved.getTime())) starts.push(moved)
  }
  return starts
}

/**
 * Every instant the occurrence of Google's `slot` can stand at on an imported
 * series, for a cancellation's or an override's match: `movedSeriesStarts`,
 * then, when it differs from those, where the series' rule as it stands now
 * generates on the local day the moved slot falls on (#570). A rule edit in
 * Cybond moves `startMinutes` but not `importOffsetMin`, so only that last
 * instant finds a row the edit rebuilt at its new time. It resolves the time
 * as generation does (`wallClockToUtc`: a skipped time at the gap's end in a
 * mid-day gap, moved back by the gap's length in one that ends the day, a repeated
 * one first), in the series' zone (UTC when it has none).
 */
export function seriesOccurrenceStarts(series: MovedSeries, slot: Date): Date[] {
  const starts = movedSeriesStarts(series, slot)
  const timeZone = series.timeZone ?? DEFAULT_SERIES_TIME_ZONE
  const day = zonedWallClock(timeZone, movedSeriesSlot(series, slot))
  const weekday = new Date(Date.UTC(day.year, day.month, day.day)).getUTCDay()
  const startMinutes =
    variantAt(series.dayVariants ?? [], weekday, BASE_SLOT)?.startMinutes ?? series.startMinutes
  const rule = wallClockToUtc(
    timeZone,
    day.year,
    day.month,
    day.day,
    Math.floor(startMinutes / MINUTES_PER_HOUR),
    startMinutes % MINUTES_PER_HOUR,
    0,
    0,
  )
  return starts.some((start) => start.getTime() === rule.getTime()) ? starts : [...starts, rule]
}

/**
 * "All in series" with a time typed in a spring-forward gap (#616): the move
 * from the edited row to the typed `slot`, or null when `start` is not where
 * generation puts the slot on its day in `timeZone` (a browser in another zone
 * typed it), so the caller moves by the instants. No instant reads a skipped
 * wall clock, so the shift runs from the row's wall clock as a move reads it
 * (the rule's own time where generation put it, else the row's own, #561) to
 * the typed wall clock itself, and the length is the typed one: the moved
 * rule stores the slot as typed (New York's 02:30 for 30 minutes, not the
 * 03:00 it stands at; Nuuk's 23:15, not 22:15).
 */
export function typedSlotMove(
  timeZone: string,
  ruleMinutes: number,
  edited: Date,
  start: Date,
  slot: WallClockSlot,
): OccurrenceMove | null {
  const day = zonedWallClock(timeZone, start)
  const typed = Date.UTC(day.year, day.month, day.day) + slot.startMinutes * MS_PER_MINUTE
  if (generationInstant(timeZone, typed).getTime() !== start.getTime()) return null
  const from = ruleWall(
    timeZone,
    { timeZone, startMinutes: ruleMinutes, importOffsetMin: 0 },
    edited,
  ).wall
  return {
    shiftSeconds: (typed - from) / MS_PER_SECOND,
    lengthSeconds: slot.durationMin * SECONDS_PER_MINUTE,
  }
}
