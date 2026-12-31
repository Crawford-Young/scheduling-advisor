// Pure mapping from an EventFormDialog create submit onto the createEvent /
// createSeries action inputs, and the seeds a create form opens with. Shared by
// the calendar's Add button, the Events page and the first run. All day math reads
// LOCAL Date getters, per the local-wall-clock invariant.
import type { SeriesSlot } from '@/lib/schemas/series-variants'
import type {
  EventFormRecurrence,
  EventFormSeed,
  EventFormValues,
} from '@/components/forms/event-form-dialog'
import type { WallClockSlot } from '@/lib/wall-clock-slot'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import { localDayDiff, shiftLocalDays } from '@/lib/calendar-shift'
import { localWallClockMinutes } from '@/lib/local-wall-clock'
import { lastMinuteOfDay } from '@/lib/last-minute-of-day'
import type { DayWindow } from '@/lib/calendar-windows'
import { localEndOfDay } from '@/lib/local-end-of-day'
import { wallClockToUtc } from '@/lib/series-generation'
import type { EventTime } from '@/lib/time-changed'

const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
// Length of the default slot, in wall-clock hours.
const DEFAULT_SLOT_HOURS = 1
// A little over a week, so every weekday's window is tried.
const WAKING_SEARCH_HOURS = 192
// A local `YYYY-MM-DD` `until` date's END OF DAY, inclusive — the series stops
// generating occurrences after this local instant. The default slot's cut end
// (`nextFullHourRange`) is the same day's last hour and minute.
export const UNTIL_END_HOUR = 23
export const UNTIL_END_MINUTE = 59
export const UNTIL_END_SECOND = 59
export const UNTIL_END_MS = 999

interface FullHourRange {
  readonly startAt: string
  readonly endAt: string
}

/**
 * Today's next full hour (local wall-clock) as real UTC instants — the default
 * slot for the header create buttons. The end is the start's local hour plus
 * one, never the start plus 60 real minutes: the form reads both ends as local
 * times on the start's date (an end before the start is the next day, #139),
 * and on a DST fall-back 60 minutes after the first 01:00
 * is the second 01:00, which reads as an end equal to its start (#191). So the
 * slot is not always an hour long: when a spring-forward skips the end hour,
 * the end lands where the gap ends (New York 01:00–03:00), and an end past
 * midnight is cut to the last existing minute of the start's day.
 */
export function nextFullHourRange(): FullHourRange {
  return slotFrom(nextFullHour())
}

function nextFullHour(): Date {
  const start = new Date()
  start.setMinutes(0, 0, 0)
  start.setHours(start.getHours() + 1)
  return start
}

/** The default slot starting at `start`, as above. */
function slotFrom(start: Date): FullHourRange {
  const end = new Date(start.getTime())
  end.setHours(start.getHours() + DEFAULT_SLOT_HOURS)
  // The default slot stays on its own day, so a slot that would end after
  // midnight (23:00 start) is cut to the last minute of that day.
  if (end.getDate() !== start.getDate()) {
    end.setTime(lastMinuteOfDay(start).getTime())
  }
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}

/** Whether `at` is inside waking hours; a sleep time at or before wake runs into the next day. */
function isAwake(at: Date, dayWindows: readonly DayWindow[]): boolean {
  const hour = at.getHours() + at.getMinutes() / MINUTES_PER_HOUR
  const { wake, sleep } = dayWindows[at.getDay()]!
  const before = dayWindows[(at.getDay() + dayWindows.length - 1) % dayWindows.length]!
  const today = hour >= wake && (sleep <= wake || hour < sleep)
  return today || (before.sleep <= before.wake && hour < before.sleep)
}

/** The first full hour from `from` inside waking hours; `from` itself when none is found. */
function firstWakingHour(from: Date, dayWindows: readonly DayWindow[]): Date {
  const at = new Date(from.getTime())
  for (let step = 0; step < WAKING_SEARCH_HOURS; step += 1) {
    if (isAwake(at, dayWindows)) return at
    at.setHours(at.getHours() + 1)
  }
  return from
}

/** The default slot: the next full hour, or the first one inside waking hours when given. */
function wakingSlot(dayWindows: readonly DayWindow[] | undefined): FullHourRange {
  const next = nextFullHour()
  return slotFrom(dayWindows === undefined ? next : firstWakingHour(next, dayWindows))
}

/** The plain "Add" seed; `dayWindows` are the waking hours, in hours, Sunday first. */
export function newEventSeed(dayWindows?: readonly DayWindow[]): Partial<EventFormValues> {
  return { ...wakingSlot(dayWindows), allDay: false }
}

/** A start that repeats weekly on its slot's local weekday, tracked (the first run's). */
export function repeatingTrackedSeed(dayWindows?: readonly DayWindow[]): Partial<EventFormValues> {
  const range = wakingSlot(dayWindows)
  return {
    ...range,
    allDay: false,
    tracked: true,
    recurrence: { freq: 'weekly', weekdays: [new Date(range.startAt).getDay()] },
  }
}

/** For the Events page's "New habit" button alone, which titles the form so. */
export function newHabitDefaults(dayWindows?: readonly DayWindow[]): EventFormSeed {
  return { ...repeatingTrackedSeed(dayWindows), asNewHabit: true }
}

/** The time fields of an edit save; empty when the save must not touch the time. */
export interface EditTimeFields {
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
}

/** The stored row's time an edit save compares against; null instants are an untimed row. */
export interface StoredTime {
  readonly start: string | null
  readonly end: string | null
  readonly allDay?: boolean
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

/** The minute of the local day an instant falls on. */
export function localMinuteOfDay(date: Date): number {
  return date.getHours() * MINUTES_PER_HOUR + date.getMinutes()
}

/**
 * Whether the saved time reads in the dialog exactly as the stored row does
 * (#139): the same All day, the same local start date and, for a timed row, the
 * same local start and end clock minutes. The end's date is not compared: the
 * dialog has one date, so a stored row over a day long, or one whose end reads
 * before its start across a fall-back hour, re-builds to a different end
 * instant even though nothing was touched. A typed gap slot always counts as
 * a change, as do missing instants on either side.
 */
function readsAsStored(values: EventFormValues, stored: StoredTime | undefined): boolean {
  if (values.wallClockSlot || !stored?.start || !stored.end) return false
  if (!values.startAt || !values.endAt) return false
  const allDay = values.allDay ?? false
  if (allDay !== (stored.allDay ?? false)) return false
  const start = new Date(values.startAt)
  const storedStart = new Date(stored.start)
  if (localDayKey(start) !== localDayKey(storedStart)) return false
  if (allDay) return true
  return (
    localMinuteOfDay(start) === localMinuteOfDay(storedStart) &&
    localMinuteOfDay(new Date(values.endAt)) === localMinuteOfDay(new Date(stored.end))
  )
}

/**
 * The time part of an edit save (cybond-specs#9). While a stored fixed event
 * STAYS fixed its time fields are read-only, so there is nothing to send — and
 * sending them would be refused: the dialog re-builds the time from minute
 * fields (seconds dropped; all-day as local 00:00–23:59), which need not equal
 * the stored instants. Sending nothing is safe because `EventFormDialog`
 * restores the seeded time when Fixed is switched back on, so a time edited
 * while Fixed was off can never be shown read-only and then dropped. Turning
 * Fixed off (or an event stored not fixed) sends the time, so a move and the
 * `fixed` change go out in ONE call.
 *
 * A time that reads as `stored` (the row as the edit opened, not the dialog's seed, which
 * an inline popover edit may already have moved) sends nothing either (#139):
 * the one date field cannot show a stored row over a day long, so re-sending
 * its re-built instants would shorten it, or add a day to a fall-back night.
 */
export function editTimeFields(
  values: EventFormValues,
  storedFixed: boolean,
  stored: StoredTime | undefined,
): EditTimeFields {
  if (storedFixed && values.fixed === true) return {}
  if (readsAsStored(values, stored)) return {}
  return {
    startAt: values.startAt ?? null,
    endAt: values.endAt ?? null,
    allDay: values.allDay ?? false,
  }
}

/** The time of a form's save, with the typed slot of one in a spring-forward gap (#616). */
export interface TypedTime {
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
  readonly wallClockSlot?: WallClockSlot
}

/** A time as the form reads it: a local day, two clock times and the days between them. */
interface TimeParts {
  readonly start: Date
  readonly end: Date
  /** Local midnight of the start's day (or the first instant that day has). */
  readonly day: Date
  readonly startMinutes: number
  readonly endMinutes: number
  /** Days from the start's date to the end's. */
  readonly endDays: number
  readonly allDay: boolean
}

function localMidnight(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

function timeParts(startAt: string, endAt: string, allDay: boolean): TimeParts {
  const start = new Date(startAt)
  const end = new Date(endAt)
  return {
    start,
    end,
    day: localMidnight(start, 0),
    startMinutes: localMinuteOfDay(start),
    endMinutes: localMinuteOfDay(end),
    endDays: localDayDiff(start, end),
    allDay,
  }
}

/** The parts of a time typed in a spring-forward gap: its slot's, which no instant reads as. */
function gapParts(parts: TimeParts, slot: WallClockSlot): TimeParts {
  const endTotal = slot.startMinutes + slot.durationMin
  // One typed in a gap that ends the day builds on the next day (`wallClockSlotStart`).
  const dayBack = parts.startMinutes < slot.startMinutes ? 1 : 0
  return {
    ...parts,
    day: localMidnight(parts.day, -dayBack),
    startMinutes: slot.startMinutes,
    endMinutes: endTotal % MINUTES_PER_DAY,
    endDays: Math.floor(endTotal / MINUTES_PER_DAY),
  }
}

/** The days to the end as the form reads them: an end clock before the start's is the next day. */
function formEndDays(startMinutes: number, endMinutes: number): number {
  return endMinutes < startMinutes ? 1 : 0
}

/**
 * `minutes` on the local date `day`. `from` is the instant the clock time was
 * read from: kept as it is on its own day (a second 01:00 stays the second), and
 * its seconds go along to another.
 */
function clockOn(day: Date, minutes: number, from: Date): Date {
  if (localDayKey(from) === localDayKey(day) && localMinuteOfDay(from) === minutes) return from
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    0,
    minutes,
    from.getSeconds(),
    from.getMilliseconds(),
  )
}

/**
 * The person's time edit over a time changed elsewhere since the form opened:
 * the day, the start clock, the end clock and All day are each theirs when they
 * differ from `opening`, the stored time the form opened over, else `current`,
 * the time stored now. A clock they changed on a time whose All day differs from
 * theirs takes their whole time of day along, since the two cannot mix. The end
 * keeps its days after the start from the side it comes from, except that a
 * changed end or a start moved over midnight is read against the start it lands
 * beside. A gap slot (#616) stands while its day does, with its length read
 * again. A time missing on any side is the person's as typed. Null when the
 * result would end before it starts.
 */
export function rebaseTime(
  values: TypedTime,
  opening: EventTime,
  current: EventTime,
): TypedTime | null {
  const { startAt, endAt, allDay = false, wallClockSlot: slot } = values
  if (!startAt || !endAt || !opening.startAt || !opening.endAt) return values
  if (!current.startAt || !current.endAt) return values
  const built = timeParts(startAt, endAt, allDay)
  const typed = slot ? gapParts(built, slot) : built
  const opened = timeParts(opening.startAt, opening.endAt, opening.allDay)
  const stored = timeParts(current.startAt, current.endAt, current.allDay)

  // An all-day time has no clock of its own: the form re-builds it.
  const clocks = !(typed.allDay && opened.allDay)
  const startTouched = clocks && typed.startMinutes !== opened.startMinutes
  const endTouched = clocks && typed.endMinutes !== opened.endMinutes
  const own =
    typed.allDay !== opened.allDay ||
    ((startTouched || endTouched) && stored.allDay !== typed.allDay)
  const startFrom = own || startTouched ? typed : stored
  const endFrom = own || endTouched ? typed : stored
  const day = localDayKey(typed.day) === localDayKey(opened.day) ? stored.day : typed.day

  const openedEndDays = formEndDays(opened.startMinutes, opened.endMinutes)
  const crossed = clocks && !own && typed.endDays !== openedEndDays
  // Read again rather than carried over, so a day is never added to the event.
  const endDays =
    crossed || (endTouched && !own && typed.endDays > 0)
      ? formEndDays(startFrom.startMinutes, endFrom.endMinutes)
      : endFrom.endDays

  const slotStands = slot !== undefined && localDayKey(day) === localDayKey(typed.day)
  const start = clockOn(day, startFrom.startMinutes, startFrom.start)
  const end = clockOn(localMidnight(day, endDays), endFrom.endMinutes, endFrom.end)
  const length = endDays * MINUTES_PER_DAY + endFrom.endMinutes - startFrom.startMinutes
  if (slotStands ? length <= 0 : end <= start) return null
  return {
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    allDay: own ? typed.allDay : stored.allDay,
    ...(slotStands
      ? { wallClockSlot: { startMinutes: startFrom.startMinutes, durationMin: length } }
      : {}),
  }
}

export interface EventCreateInput {
  readonly title: string
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly color: string | null
  readonly visibility?: Visibility
  readonly location: string | null
  readonly description: string | null
  /** Shared flags; absent lets the server apply shareDetailsByDefault. */
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  readonly fixed: boolean
  /** The dialog's full block list; absent leaves the action's default (none). */
  readonly details?: readonly DetailBlock[]
  /** Reminder lead time (cybond-specs#5); absent leaves the action's default (none). */
  readonly remindMinutesBefore?: RemindMinutesBefore | null
}

/** A one-off (no recurrence) create submit → createEvent's input. */
export function toEventCreateInput(values: EventFormValues): EventCreateInput {
  return {
    title: values.title,
    startAt: values.startAt ?? null,
    endAt: values.endAt ?? null,
    allDay: values.allDay ?? false,
    color: values.color ?? null,
    visibility: values.visibility,
    location: values.location ?? null,
    description: values.description ?? null,
    locationVisible: values.locationVisible,
    descriptionVisible: values.descriptionVisible,
    tracked: values.tracked ?? false,
    fixed: values.fixed ?? false,
    weeklyTarget: values.weeklyTarget ?? null,
    details: values.details,
    remindMinutesBefore: values.remindMinutesBefore,
  }
}

/**
 * A one-off create plus one copy per "Repeat on…" weekday (cybond-specs#19),
 * each on that weekday of the event's Sunday-first week at the same local
 * time, in day order. Every copy is an independent event, never a series.
 */
export function toRepeatOnCreateInputs(values: EventFormValues): EventCreateInput[] {
  const base = toEventCreateInput(values)
  const { startAt, endAt } = base
  if (startAt === null || endAt === null) return [base]
  const ownDay = new Date(startAt).getDay()
  const offsets = [ownDay, ...(values.repeatOn ?? []).filter((day) => day !== ownDay)]
    .map((day) => day - ownDay)
    .sort((a, b) => a - b)
  return offsets.map((offset) =>
    offset === 0
      ? base
      : { ...base, startAt: shiftLocalDays(startAt, offset), endAt: shiftLocalDays(endAt, offset) },
  )
}

export interface SeriesSubmitInput {
  /** The id the dialog named the new series with (#646): a retry sends it again. */
  readonly id?: string
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly color: string | null
  readonly visibility?: Visibility
  /** Fill fields, like visibility; absent lets the server apply shareDetailsByDefault. */
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  /** Fixed (cybond-specs#9) — a fill field like tracking. */
  readonly fixed: boolean
  /** A fill field: stamped onto each occurrence at generation. */
  readonly details?: readonly DetailBlock[]
  /** Reminder lead time (cybond-specs#5) — a fill field stamped at generation. */
  readonly remindMinutesBefore?: RemindMinutesBefore | null
  readonly freq: EventFormRecurrence['freq']
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
  readonly nthOrdinal?: number
  readonly nthWeekday?: number
  readonly month?: number
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string
  readonly anchorStartAt: string
  readonly until: Date | null
  /** The extra times a day (cybond-specs#58), when the dialog has any. */
  readonly slots?: readonly SeriesSlot[]
}

// Local minutes-since-midnight reading of a real UTC instant.
function localMinutesSinceMidnight(iso: string): number {
  const d = new Date(iso)
  return d.getHours() * MINUTES_PER_HOUR + d.getMinutes()
}

/**
 * Where generation starts a slot typed in a spring-forward gap (#616), in the
 * browser's zone, through `wallClockToUtc` (New York's 02:30 at the gap's end,
 * 03:00 EDT; Nuuk's 23:15 moved back to 22:15 to keep its day). `startAt` is the instant the dialog built from the
 * typed start, past the gap; one typed in a gap that ends the day builds on the
 * next day, reading earlier than typed, so the slot's day is the one before.
 */
export function wallClockSlotStart(startAt: string, slot: WallClockSlot): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const built = new Date(startAt)
  const dayBack = localMinutesSinceMidnight(startAt) < slot.startMinutes ? 1 : 0
  const day = { year: built.getFullYear(), month: built.getMonth(), day: built.getDate() - dayBack }
  const hour = Math.floor(slot.startMinutes / MINUTES_PER_HOUR)
  const minute = slot.startMinutes % MINUTES_PER_HOUR
  return wallClockToUtc(timeZone, day.year, day.month, day.day, hour, minute, 0, 0).toISOString()
}

/**
 * A recurrence-bearing create submit → createSeries' input. Rule fields are
 * copied straight from the already fully-formed EventFormRecurrence (never
 * rebuilt). `values.startAt`/`endAt` are always real instants here —
 * EventFormDialog refuses to submit without a date. A time typed in a
 * spring-forward gap (#616) stores the typed `wallClockSlot`, anchored where
 * generation puts it, so the first day's occurrence is past the anchor's mark.
 */
export function toSeriesSubmitInput(values: EventFormValues): SeriesSubmitInput {
  const recurrence = values.recurrence!
  const startAt = values.startAt!
  const endAt = values.endAt!
  const slot = values.wallClockSlot
  return {
    ...(values.seriesId === undefined ? {} : { id: values.seriesId }),
    title: values.title,
    description: values.description ?? null,
    location: values.location ?? null,
    color: values.color ?? null,
    visibility: values.visibility,
    locationVisible: values.locationVisible,
    descriptionVisible: values.descriptionVisible,
    // A series is a habit unless the dialog says otherwise (#798).
    tracked: values.tracked ?? true,
    fixed: values.fixed ?? false,
    weeklyTarget: values.weeklyTarget ?? null,
    details: values.details,
    remindMinutesBefore: values.remindMinutesBefore,
    freq: recurrence.freq,
    weekdays: recurrence.weekdays,
    dayOfMonth: recurrence.dayOfMonth,
    nthOrdinal: recurrence.nthOrdinal,
    nthWeekday: recurrence.nthWeekday,
    month: recurrence.month,
    startMinutes: slot?.startMinutes ?? localMinutesSinceMidnight(startAt),
    durationMin: slot?.durationMin ?? localWallClockMinutes(startAt, endAt),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    anchorStartAt: slot ? wallClockSlotStart(startAt, slot) : startAt,
    until: recurrence.until ? localEndOfDay(recurrence.until) : null,
    ...(values.slots === undefined ? {} : { slots: values.slots }),
  }
}
