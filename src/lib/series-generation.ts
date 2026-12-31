// Pure TZ-aware series-generation core for the `event_series` → `events`
// sliding window (wave 4 event-level recurrence). No server dependencies
// (auth/db) — every export here is a plain function/constant so it can be
// unit-tested without mocking, and reused by any server action that needs to
// generate a series' upcoming events. Replaces `event-generation.ts` (the
// activity-schedule core, retired at A3) with day-iteration over any of the
// four recurrence frequencies instead of week-anchor iteration over slots.
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SeriesSlot } from '@/lib/schemas/series-variants'
import type { Visibility } from '@/lib/schemas/visibility'
import {
  daySlots,
  variantAt,
  type DaySlot,
  type SlotRule,
  type SlotTimes,
} from '@/lib/series-slots'

const DAYS_PER_WEEK = 7
const HOURS_PER_DAY = 24
export const MINUTES_PER_HOUR = 60
const SECONDS_PER_MINUTE = 60
const MS_PER_SECOND = 1000
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND
const MS_PER_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE

/** Milliseconds in one week — the shared unit for window math. */
const MS_PER_WEEK: number =
  DAYS_PER_WEEK * HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND

// Sentinel nth-ordinal that selects the LAST occurrence of a weekday in a month.
const LAST_ORDINAL = -1
// Divisor that takes the midpoint of a span in a binary search.
const BISECT = 2
// How far apart `zoneOffsets` looks for a change: closer than two changes ever fall today.
const OFFSET_PROBE_MS = MS_PER_WEEK

// Sliding-window horizon: how far past `now` a generation sweep fans a series
// out. Raising it closes Undo early for merges still open at that release: their
// mark is worked out again with this value (`src/lib/series-merge.ts`), not stored.
export const HORIZON_WEEKS = 8

// Zone used when a series has no `timeZone` — recurrence wall-clock is read as
// UTC (no offset correction). `Intl` resolves 'UTC' with a constant zero
// offset, so this shares the same TZ-aware code path as a real IANA zone
// rather than needing a separate branch. The one definition: the series core
// and the rule shift read it from here.
export const DEFAULT_TIME_ZONE = 'UTC'

// High-water mark floor when a series has never generated before — every real
// slotStart is strictly after this.
const EPOCH = new Date(0)

export interface GenerationWindow {
  readonly from: Date
  readonly to: Date
}

export interface GeneratedEventSeed {
  // The slot it is for: 0 for the series' own time (cybond-specs#58).
  readonly seriesSlot: number
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly color: string | null
  readonly visibility: Visibility
  // Per-detail visibility (cybond-specs#8) — fill fields like visibility.
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  // Fixed (cybond-specs#9) — a fill field like tracking.
  readonly fixed: boolean
  // Reminder lead time in minutes (cybond-specs#5) — a fill field like tracking.
  readonly remindMinutesBefore: number | null
  readonly details: readonly DetailBlock[]
  readonly startAt: Date
  readonly endAt: Date
}

/**
 * One weekday's overrides (cybond-specs#46, `dayVariantSchema` in
 * src/lib/schemas/series-variants.ts), with its details already parsed. A key
 * that is absent takes the series' own value.
 */
export interface GenerationDayVariant {
  readonly weekday: number
  // The slot it changes; absent, the series' own (cybond-specs#58).
  readonly slot?: number
  readonly title?: string
  readonly description?: string | null
  readonly startMinutes?: number
  readonly durationMin?: number
  readonly details?: readonly DetailBlock[]
}

// Slim projection of an `event_series` row — only the fields generation reads.
export interface GenerationSeries {
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly color: string | null
  readonly visibility: Visibility
  // Per-detail visibility (cybond-specs#8) — fill fields like visibility.
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  // Tracking fill fields — stamped onto each occurrence like visibility.
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  // Fixed (cybond-specs#9) — a fill field, never generation-affecting.
  readonly fixed: boolean
  // Reminder lead time (cybond-specs#5) — a fill field, never generation-affecting.
  readonly remindMinutesBefore: number | null
  readonly details: readonly DetailBlock[]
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
  readonly generatedThrough: Date | null
  // Extra times a day, each with its number (cybond-specs#58).
  readonly slots: readonly SeriesSlot[]
  // Per-weekday overrides (cybond-specs#46): at most one per weekday and slot.
  readonly dayVariants: readonly GenerationDayVariant[]
}

export interface GenerateSeriesSeedsArgs {
  readonly series: GenerationSeries
  readonly window: GenerationWindow
  /**
   * Millisecond timestamps of the series' existing events, pending or
   * completed (#797), and of the rows a rebuild keeps or skips. A slot
   * landing exactly on one is skipped, so a rule-edit regeneration (which
   * resets `generatedThrough` to the edit window's floor) never re-creates an event for a day that
   * already has one. Omit for the plain first-generation path.
   */
  readonly existingStartAtMs?: ReadonlySet<number>
  /**
   * Starts of the series' occurrences a rule edit kept because each is fixed
   * on its own (#285). A slot on the same local calendar day as one (in the
   * series' time zone) is skipped whatever its time, so the rebuilt rule never
   * puts a second occurrence on a day that still holds a kept one.
   */
  readonly keptStartAts?: readonly Date[]
  /**
   * Kept occurrences that hold only their own slot of their local day
   * (cybond-specs#58): the day's other slots are still made. One whose slot
   * was removed holds none.
   */
  readonly keptSlotStarts?: readonly KeptSlotStart[]
  /**
   * The kept occurrences that are all-day (#291), each as its stored span. An
   * all-day event holds the local 00:00–23:59 of the browser that saved it, so
   * in another zone its start is not a day boundary in the series' zone and the
   * start's local day there can be the wrong one. A slot inside a span
   * (inclusive) is skipped instead, wherever the series' own day boundary falls.
   */
  readonly keptAllDaySpans?: readonly KeptSpan[]
  /**
   * Local calendar days, as `localDayKeys` keys, that get no slot whatever its
   * time (#518, #569): a rule edit or the sweep on an imported series keys
   * Google's skipped slots by the day they stand on, in the zone they stand in,
   * so a new time never fills a day Google skips. A key is a calendar date, matched against the
   * slot's local date in the series' own zone.
   */
  readonly skipLocalDays?: ReadonlySet<string>
  /**
   * A weekday-scoped rebuild (cybond-specs#46): only the days of this weekday
   * (0 = Sunday, in the series' zone) get a seed; the others keep their rows.
   */
  readonly onlyWeekday?: number
  /** A slot-scoped rebuild (cybond-specs#58): only these slots get a seed. */
  readonly onlySlots?: readonly number[]
}

/**
 * One kept occurrence and the slot it holds. `slot` is null for a row of a
 * series merged into this one, whose number is that series' own: it holds the
 * slot of its day that starts nearest to it.
 */
export interface KeptSlotStart {
  readonly startAt: Date
  readonly slot: number | null
}

export interface KeptSpan {
  readonly startAt: Date
  readonly endAt: Date
}

/** window.from = now, window.to = now + HORIZON_WEEKS weeks. */
export function resolveGenerationWindow(now: Date): GenerationWindow {
  return {
    from: new Date(now.getTime()),
    to: new Date(now.getTime() + HORIZON_WEEKS * MS_PER_WEEK),
  }
}

/**
 * High-water mark to advance a series' `generatedThrough` to after a sweep:
 * min(window.to, until), but never behind `previous` (the current mark). A
 * fully-elapsed bounded series never generates again: its mark stays at
 * `until`, or at `previous` when that is later (a rule edit's reset (to now, or the first day)
 * with `until` already past); a series generated ahead of the sliding window (a Shift drag weeks
 * out, or an anchor past the horizon, cybond-specs#26) keeps its mark, so a
 * later sweep cannot regenerate an occurrence deleted there.
 */
export function nextGeneratedThrough(
  window: GenerationWindow,
  until: Date | null,
  previous: Date | null = null,
): Date {
  const to = window.to.getTime()
  const next = until === null ? to : Math.min(to, until.getTime())
  return new Date(previous === null ? next : Math.max(next, previous.getTime()))
}

/**
 * Window a rule edit regenerates over (#202): the sliding window from
 * max(now, local midnight of the series' first day). Flooring at the start's
 * local DAY, not its instant, keeps the first day when the edit moves the time
 * earlier; a start past the horizon shifts the whole window, so its rows are
 * rebuilt rather than lost. A null start (no anchor) is the window from now.
 */
export function ruleEditWindow(
  now: Date,
  series: { readonly startsAt: Date | null; readonly timeZone: string | null },
): GenerationWindow {
  if (series.startsAt === null) return resolveGenerationWindow(now)
  const firstDay = localDayStart(series.timeZone, series.startsAt)
  return resolveGenerationWindow(new Date(Math.max(now.getTime(), firstDay.getTime())))
}

/**
 * Window a create generates over: the sliding window, from the anchor instead of
 * now when the anchor is earlier on today's local day in the series' zone, so
 * today's session exists once its time has begun.
 */
export function createWindow(
  now: Date,
  series: { readonly startsAt: Date | null; readonly timeZone: string | null },
): GenerationWindow {
  const window = resolveGenerationWindow(now)
  const { startsAt, timeZone } = series
  if (startsAt === null || startsAt >= now) return window
  const today = localDayStart(timeZone, now).getTime()
  if (localDayStart(timeZone, startsAt).getTime() !== today) return window
  return { from: startsAt, to: window.to }
}

/** `rows`, each one begun by `now` marked as reminded, so no reminder is sent for it. */
export function stampBegun<
  Row extends { readonly startAt?: Date | null; readonly reminderSentAt?: Date | null },
>(rows: readonly Row[], now: Date): Row[] {
  return rows.map((row) =>
    row.startAt && row.startAt <= now ? { ...row, reminderSentAt: now } : row,
  )
}

/** When a stored row stands. */
export interface StoredSlot {
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly seriesSlot: number
}

/**
 * Whether `row` stands where the rule generates it (cybond-specs#46): a timed
 * row on one of the rule's days, at the time its own slot has that weekday (its
 * variant's start and length, else the slot's), resolved as generation resolves it
 * (`wallClockToUtc`, `slotEnd`). A row moved on its own does not.
 */
export function onStoredSlot(
  series: SlotRule & { readonly timeZone: string | null },
  row: StoredSlot,
): boolean {
  if (row.startAt === null || row.endAt === null || row.allDay) return false
  const zone = series.timeZone ?? DEFAULT_TIME_ZONE
  const day = zonedWallClock(zone, row.startAt)
  const weekday = localWeekday(day.year, day.month, day.day)
  if (series.freq === 'weekly' && series.weekdays?.includes(weekday) !== true) return false
  const slot = daySlots(series, weekday).find((entry) => entry.slot === row.seriesSlot)
  if (slot === undefined) return false
  const hour = Math.floor(slot.startMinutes / MINUTES_PER_HOUR)
  const minute = slot.startMinutes % MINUTES_PER_HOUR
  const start = wallClockToUtc(zone, day.year, day.month, day.day, hour, minute, 0, 0)
  const end = slotEnd(zone, day, hour, minute, slot.durationMin, start)
  return row.startAt.getTime() === start.getTime() && row.endAt.getTime() === end.getTime()
}

/** Whether the rule plans a session on `instant`'s local day. */
export function plansDayOf(
  series: Pick<SlotRule, 'freq' | 'weekdays'> & { readonly timeZone: string | null },
  instant: Date,
): boolean {
  if (series.freq !== 'weekly') return true
  const day = zonedWallClock(series.timeZone ?? DEFAULT_TIME_ZONE, instant)
  return series.weekdays?.includes(localWeekday(day.year, day.month, day.day)) === true
}

/** Midnight of `instant`'s local calendar day in `timeZone` (UTC when null). */
export function localDayStart(timeZone: string | null, instant: Date): Date {
  const zone = timeZone ?? DEFAULT_TIME_ZONE
  const day = zonedWallClock(zone, instant)
  return wallClockToUtc(zone, day.year, day.month, day.day, 0, 0, 0, 0)
}

/** The last millisecond of the local day of `at`, or of the one `later` days after it. */
export function localDayEnd(zone: string, at: Date, later = 0): Date {
  const { year, month, day } = zonedWallClock(zone, at)
  return new Date(wallClockToUtc(zone, year, month, day + later + 1, 0, 0, 0, 0).getTime() - 1)
}

// ─── TZ-aware wall-clock ↔ UTC construction ────────────────────────────────
// Ported VERBATIM from src/lib/event-generation.ts:93-173 (retired at A3). No
// new dependency: Intl.DateTimeFormat (Node ships full ICU) resolves a zone's
// offset at any instant, which is all that's needed to convert a local
// wall-clock to a UTC instant across DST. Exported for weekly-fit.ts, whose
// viewer-zone week (#85) is built from the same helpers.

interface WallClock {
  readonly year: number
  readonly month: number // 0-based, to match Date.UTC
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
}

// One formatter per zone: constructing an Intl.DateTimeFormat is far costlier than
// formatting with it, and zoneOffsetMs's searches call zonedWallClock thousands of
// times. A zone Intl rejects throws from the constructor before anything is set, so
// no broken entry is ever cached.
const wallClockFormatters = new Map<string, Intl.DateTimeFormat>()

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = wallClockFormatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    wallClockFormatters.set(timeZone, formatter)
  }
  return formatter
}

/** Local wall-clock (calendar + time-of-day) of a UTC instant in `timeZone`. */
export function zonedWallClock(timeZone: string, instant: Date): WallClock {
  const parts = wallClockFormatter(timeZone).formatToParts(instant)
  // Non-null: the fixed set of options above always yields every part below —
  // no defensive fallback branch needed (guaranteed by Intl's contract, not
  // by any external input this module receives).
  const get = (type: string): number => Number(parts.find((p) => p.type === type)!.value)
  // Some ICU builds render midnight as hour 24 under hour12:false.
  const hour = get('hour') % HOURS_PER_DAY
  return {
    year: get('year'),
    month: get('month') - 1,
    day: get('day'),
    hour,
    minute: get('minute'),
    second: get('second'),
  }
}

// Offset (ms) such that localWallClock = utc + offset, at `instant` in `timeZone`.
function zoneOffsetMs(timeZone: string, instant: Date): number {
  const wc = zonedWallClock(timeZone, instant)
  const asUtc = Date.UTC(wc.year, wc.month, wc.day, wc.hour, wc.minute, wc.second)
  const instantSec = Math.floor(instant.getTime() / MS_PER_SECOND) * MS_PER_SECOND
  return asUtc - instantSec
}

// First instant in (`before`, `after`] at which `timeZone`'s offset is no
// longer the one in force at `before`. The caller guarantees the offset at
// `after` already differs and changes once in between (a spring-forward gap).
// Offsets change on a whole second, so halving the span down to one
// millisecond lands exactly on it.
function offsetChangeInstant(timeZone: string, before: number, after: number): number {
  const offsetBefore = zoneOffsetMs(timeZone, new Date(before))
  let lo = before
  let hi = after
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / BISECT)
    if (zoneOffsetMs(timeZone, new Date(mid)) === offsetBefore) lo = mid
    else hi = mid
  }
  return hi
}

/** The offsets of a zone over a span of time: `seconds[i]` holds from `from[i]` (epoch ms) on. */
export interface ZoneOffsets {
  readonly from: readonly number[]
  readonly seconds: readonly number[]
}

/** Every offset `timeZone` has from `start` until `end` (epoch ms), each with when it begins. */
export function zoneOffsets(timeZone: string, start: number, end: number): ZoneOffsets {
  const offsetAt = (at: number): number => zoneOffsetMs(timeZone, new Date(at)) / MS_PER_SECOND
  const from = [start]
  const seconds = [offsetAt(start)]
  let at = start
  while (at < end) {
    const next = Math.min(at + OFFSET_PROBE_MS, end)
    if (offsetAt(next) === seconds.at(-1)) {
      at = next
      continue
    }
    at = offsetChangeInstant(timeZone, at, next)
    from.push(at)
    seconds.push(offsetAt(at))
  }
  return { from, seconds }
}

// `found` is a real reading of the wall-clock `guess` (as UTC ms). Whether it
// is the first or second of a fall-back's repeated hour depends on which side
// of the change the guess lands (New York's 01:30Z is before it, Berlin's 02:30Z
// after), so try the offset in force a day earlier: if it also maps back to
// the wall-clock, that earlier instant is the first occurrence (#294).
// Defensive in tzdb 2026e (#380): the `earlier < found` guard, and this call
// from wallClockToUtc's recorrected branch, only change an answer when two
// offset changes fall within about a day of each other, and the closest pair in
// any zone is four days apart (Africa/Freetown, 1939). Both are pinned by
// synthetic zones in series-generation.test.ts, for a zone that changes twice.
function firstReading(timeZone: string, guess: number, found: number): number {
  const earlierOffset = zoneOffsetMs(timeZone, new Date(guess - MS_PER_DAY))
  const earlier = guess - earlierOffset
  if (earlier < found && zoneOffsetMs(timeZone, new Date(earlier)) === earlierOffset) return earlier
  return found
}

// UTC instant whose LOCAL wall-clock in `timeZone` equals the given components.
// Two-pass guess-and-correct: guess by treating the wall-clock as UTC, resolve
// the offset at that guess, correct, then re-resolve once (handles a DST offset
// change straddling the guess). A wall-clock that a spring-forward skips names
// no instant at all (#150): neither offset maps back to it. It resolves to the
// first instant after the gap when that is still on the requested local date
// (a skipped local midnight is the day's first instant, 01:00, not 23:00 the
// evening before). When the gap ends the day (Nuuk: Saturday 23:00 → Sunday
// 00:00) it moves back by the gap's length instead (23:15 → 22:15), so a slot
// keeps its own day and week. A gap a whole day long (Apia 2011-12-30) leaves
// neither on the date and keeps the first instant after the gap. A wall-clock a
// fall-back repeats names two instants; every zone takes the FIRST, the earlier
// one still on the old offset (#294), as Temporal's 'compatible' does.
export function wallClockToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
): Date {
  const guess = Date.UTC(year, month, day, hour, minute, second, ms)
  const offset1 = zoneOffsetMs(timeZone, new Date(guess))
  const corrected = guess - offset1
  const offset2 = zoneOffsetMs(timeZone, new Date(corrected))
  if (offset2 === offset1) return new Date(firstReading(timeZone, guess, corrected))
  const recorrected = guess - offset2
  if (zoneOffsetMs(timeZone, new Date(recorrected)) === offset2) {
    return new Date(firstReading(timeZone, guess, recorrected))
  }
  // In a gap the offset grows, so the new (larger) one gives the instant before
  // the change — the wall time moved back by the gap's length, read on the old
  // offset — and the old (smaller) one an instant at or after it.
  const oldOffset = Math.min(offset1, offset2)
  const newOffset = Math.max(offset1, offset2)
  const movedBack = guess - newOffset
  const gapEnd = offsetChangeInstant(timeZone, movedBack, guess - oldOffset)
  // Both readings as wall-clock-as-UTC, compared with the requested date.
  if (gapEnd + newOffset < Date.UTC(year, month, day + 1)) return new Date(gapEnd)
  if (movedBack + oldOffset >= Date.UTC(year, month, day)) return new Date(movedBack)
  return new Date(gapEnd)
}

// An end has no day to keep (#579): a wall clock that `wallClockToUtc` moved
// back out of a gap that ends the day (it reads earlier than asked) resolves to
// the gap's end instead, as an end in a mid-day gap does. Moved back by the
// gap's length, the instant plus that length is the wall clock read on the old
// offset, at or past the gap's end.
function endInstant(timeZone: string, wallMs: number, resolved: Date): Date {
  const read = zonedWallClock(timeZone, resolved)
  const readMs = Date.UTC(read.year, read.month, read.day, read.hour, read.minute, read.second)
  if (readMs >= wallMs) return resolved
  const at = resolved.getTime()
  return new Date(offsetChangeInstant(timeZone, at, at + wallMs - readMs))
}

// A slot's end (#370): its wall-clock start plus `durationMin` minutes, resolved
// through `wallClockToUtc` like the start, so a slot that itself spans a DST
// change ends at the right local time (01:00 + 120 min is 03:00 on both change
// nights). The wall-clock sum may roll into the next local day. An end inside
// any gap resolves to the gap's end (`endInstant`, #579). A start a gap moved
// FORWARD (New York's 02:30 to 03:00 EDT) is measured from where it landed, its
// own wall clock, not the skipped one (#584): 02:30 + 60 min runs 03:00–04:00
// EDT. Measured from 02:30, a longer slot could end earlier (02:00 + 75 min at
// 03:15, + 60 min at 04:00 by the real-length fallback it needed). A start moved
// BACK (Nuuk's day-ending gap) keeps its asked wall clock, so every start is
// measured from the later of the two and every other start is unchanged. A
// first-reading wall clock never maps to an earlier instant than an earlier
// wall clock does, so the end is always after the start: for any start, a
// longer slot never ends earlier.
export function slotEnd(
  timeZone: string,
  day: { year: number; month: number; day: number },
  hour: number,
  minute: number,
  durationMin: number,
  start: Date,
): Date {
  const landed = zonedWallClock(timeZone, start)
  const from = Math.max(
    Date.UTC(day.year, day.month, day.day, hour, minute),
    Date.UTC(landed.year, landed.month, landed.day, landed.hour, landed.minute),
  )
  const wall = new Date(from + durationMin * MS_PER_MINUTE)
  return endInstant(
    timeZone,
    wall.getTime(),
    wallClockToUtc(
      timeZone,
      wall.getUTCFullYear(),
      wall.getUTCMonth(),
      wall.getUTCDate(),
      wall.getUTCHours(),
      wall.getUTCMinutes(),
      0,
      0,
    ),
  )
}

// Weekday (0 = Sunday) of a local calendar date — Date.UTC as a pure calendar proxy.
export function localWeekday(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month, day)).getUTCDay()
}

interface CalendarDay {
  readonly year: number
  readonly month: number
  readonly day: number
}

// Adds `n` calendar days to a local (y, m, d), normalizing month/year rollover.
export function addCalendarDays(year: number, month: number, day: number, n: number): CalendarDay {
  const d = new Date(Date.UTC(year, month, day + n))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() }
}

// ─── Recurrence rule matching ──────────────────────────────────────────────

// Days in a (year, 0-based month) — Date.UTC day 0 of the next month rolls back
// to the last day of this one.
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

// Day-of-month for a monthly/yearly rule, clamped to the month's length — one
// clamp covers 31st→short months AND Feb 29→28.
function clampDayOfMonth(year: number, month: number, dayOfMonth: number): number {
  return Math.min(dayOfMonth, daysInMonth(year, month))
}

// Calendar day of the nth `weekday` in a (year, 0-based month). Ordinal 1–4 =
// the nth occurrence; LAST_ORDINAL (-1) = the last occurrence.
export function nthWeekdayDate(
  year: number,
  month: number,
  ordinal: number,
  weekday: number,
): number {
  if (ordinal === LAST_ORDINAL) {
    const lastDay = daysInMonth(year, month)
    const lastWeekday = localWeekday(year, month, lastDay)
    return lastDay - ((lastWeekday - weekday + DAYS_PER_WEEK) % DAYS_PER_WEEK)
  }
  const firstWeekday = localWeekday(year, month, 1)
  const firstDate = 1 + ((weekday - firstWeekday + DAYS_PER_WEEK) % DAYS_PER_WEEK)
  return firstDate + (ordinal - 1) * DAYS_PER_WEEK
}

// One local calendar day as a set key.
function localDayKey(day: { year: number; month: number; day: number }): string {
  return `${day.year}-${day.month}-${day.day}`
}

/**
 * The local calendar days (in `timeZone`, UTC when null) of `startAtMs`, as
 * `skipLocalDays` keys (#518). A slot generation resolves stays on its own
 * date across a DST change (`wallClockToUtc`), so its key is its rule's day.
 */
export function localDayKeys(timeZone: string | null, startAtMs: Iterable<number>): Set<string> {
  const zone = timeZone ?? DEFAULT_TIME_ZONE
  const keys = new Set<string>()
  for (const ms of startAtMs) keys.add(localDayKey(zonedWallClock(zone, new Date(ms))))
  return keys
}

/**
 * The local days (`localDayKeys`) of an imported series' skipped slots, keyed
 * in the zone the slots were read in: the series' stored zone, which a zone
 * edit has not yet replaced (#518). A series with none is not imported. A rule
 * edit (`editRule`, src/server/core/series.ts) and the sweep (`generateEvents`,
 * src/server/generation.ts) key them the same way (#569).
 */
export function skippedDays(
  timeZone: string | null,
  slots: ReadonlySet<number> | undefined,
): Set<string> | undefined {
  return slots === undefined ? undefined : localDayKeys(timeZone, slots)
}

// Whether a local calendar day satisfies the series' recurrence rule.
function matchesRule(series: GenerationSeries, year: number, month: number, day: number): boolean {
  switch (series.freq) {
    case 'daily':
      return true
    case 'weekly':
      // A weekly row stored with no weekdays lists no day, as its pattern words
      // and weekly target read it: it generates nothing rather than throwing.
      return (series.weekdays ?? []).includes(localWeekday(year, month, day))
    case 'monthly':
      if (series.dayOfMonth !== null) {
        return day === clampDayOfMonth(year, month, series.dayOfMonth)
      }
      return day === nthWeekdayDate(year, month, series.nthOrdinal!, series.nthWeekday!)
    case 'yearly':
      return month === series.month! - 1 && day === clampDayOfMonth(year, month, series.dayOfMonth!)
  }
}

// A slot of one local day as a set key.
function daySlotKey(dayKey: string, slot: number): string {
  return `${dayKey}/${slot}`
}

// The slot of its local day a kept occurrence holds, as a `daySlotKey`.
function heldSlotKey(series: GenerationSeries, timeZone: string, kept: KeptSlotStart): string {
  const slot = kept.slot ?? nearestSlot(series, timeZone, kept.startAt)
  return daySlotKey(localDayKey(zonedWallClock(timeZone, kept.startAt)), slot)
}

/** The number of the series' time that starts nearest to `startAt` on its local day. */
export function nearestSlot(series: SlotTimes, timeZone: string, startAt: Date): number {
  const clock = zonedWallClock(timeZone, startAt)
  const minutes = clock.hour * MINUTES_PER_HOUR + clock.minute
  const away = ({ startMinutes }: DaySlot): number => Math.abs(startMinutes - minutes)
  const nearest = daySlots(series, localWeekday(clock.year, clock.month, clock.day)).reduce(
    (best, entry) => (away(entry) < away(best) ? entry : best),
  )
  return nearest.slot
}

/**
 * Every seed the series produces for `window`, TZ-aware and high-water gated.
 * Walks each local calendar day (in `series.timeZone`, UTC fallback when null)
 * from the window's start; for a day matching the recurrence rule, places one
 * event per slot that runs that day (cybond-specs#58) at the slot's wall-clock
 * `startMinutes` (its weekday variant's, when that names one,
 * cybond-specs#46), converts to a UTC instant, and includes it only when it lands strictly after `generatedThrough`, within
 * [window.from, window.to), at or before `until`, and not already present.
 */
export function generateSeriesSeeds(args: GenerateSeriesSeedsArgs): GeneratedEventSeed[] {
  const { series, window, existingStartAtMs } = args
  const timeZone = series.timeZone ?? DEFAULT_TIME_ZONE
  const keptDays = new Set(
    (args.keptStartAts ?? []).map((startAt) => localDayKey(zonedWallClock(timeZone, startAt))),
  )
  const keptSpans = (args.keptAllDaySpans ?? []).map((span) => ({
    from: span.startAt.getTime(),
    to: span.endAt.getTime(),
  }))
  const heldSlots = new Set(
    (args.keptSlotStarts ?? []).map((kept) => heldSlotKey(series, timeZone, kept)),
  )
  const highWaterMark = series.generatedThrough ?? EPOCH
  // Two slots a spring-forward gap puts on one instant make one occurrence.
  const seeded = new Set<number>()
  const seeds: GeneratedEventSeed[] = []

  let cursor: { year: number; month: number; day: number } = zonedWallClock(timeZone, window.from)
  for (;;) {
    const dayStartUtc = wallClockToUtc(timeZone, cursor.year, cursor.month, cursor.day, 0, 0, 0, 0)
    // Asked this way round, an end that is no date makes nothing.
    if (!(dayStartUtc.getTime() < window.to.getTime())) break

    const day = cursor
    const weekday = localWeekday(day.year, day.month, day.day)
    const dayKey = localDayKey(day)
    const runs =
      (args.onlyWeekday === undefined || args.onlyWeekday === weekday) &&
      matchesRule(series, day.year, day.month, day.day) &&
      !keptDays.has(dayKey) &&
      !args.skipLocalDays?.has(dayKey)
    for (const slot of runs ? daySlots(series, weekday) : []) {
      if (args.onlySlots?.includes(slot.slot) === false) continue
      const hour = Math.floor(slot.startMinutes / MINUTES_PER_HOUR)
      const minute = slot.startMinutes % MINUTES_PER_HOUR
      const slotStart = wallClockToUtc(timeZone, day.year, day.month, day.day, hour, minute, 0, 0)
      const t = slotStart.getTime()
      if (
        t > highWaterMark.getTime() &&
        t >= window.from.getTime() &&
        t < window.to.getTime() &&
        (series.until === null || t <= series.until.getTime()) &&
        !existingStartAtMs?.has(t) &&
        !seeded.has(t) &&
        !heldSlots.has(daySlotKey(dayKey, slot.slot)) &&
        !keptSpans.some((span) => t >= span.from && t <= span.to)
      ) {
        // The weekday's variant of this slot, if any; `daySlots` has already
        // read its title, time and length, and the rest falls back to the series.
        const variant = variantAt(series.dayVariants, weekday, slot.slot)
        seeded.add(t)
        seeds.push({
          seriesSlot: slot.slot,
          title: slot.title,
          description:
            variant?.description !== undefined ? variant.description : series.description,
          location: series.location,
          color: series.color,
          visibility: series.visibility,
          locationVisible: series.locationVisible,
          descriptionVisible: series.descriptionVisible,
          tracked: series.tracked,
          weeklyTarget: series.weeklyTarget,
          fixed: series.fixed,
          remindMinutesBefore: series.remindMinutesBefore,
          details: variant?.details ?? series.details,
          startAt: slotStart,
          endAt: slotEnd(timeZone, day, hour, minute, slot.durationMin, slotStart),
        })
      }
    }

    cursor = addCalendarDays(day.year, day.month, day.day, 1)
  }

  return seeds
}
