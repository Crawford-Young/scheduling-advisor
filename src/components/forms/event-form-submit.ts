// Pure mapping from an EventFormDialog create submit onto the createEvent /
// createSeries action inputs. Shared by the calendar's Add menu (Event /
// Habit) and the Events page's "New habit" button. All day math reads
// LOCAL Date getters, per the local-wall-clock invariant.
import type { SeriesSlot } from '@/lib/schemas/series-variants'
import type { EventFormRecurrence, EventFormValues } from '@/components/forms/event-form-dialog'
import type { WallClockSlot } from '@/lib/wall-clock-slot'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import { shiftLocalDays } from '@/lib/calendar-shift'
import { localWallClockMinutes } from '@/lib/local-wall-clock'
import { lastMinuteOfDay } from '@/lib/last-minute-of-day'
import { localEndOfDay } from '@/lib/local-end-of-day'
import { wallClockToUtc } from '@/lib/series-generation'

const MINUTES_PER_HOUR = 60
// Length of the default slot, in wall-clock hours.
const DEFAULT_SLOT_HOURS = 1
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
  const start = new Date()
  start.setMinutes(0, 0, 0)
  start.setHours(start.getHours() + 1)
  const end = new Date(start.getTime())
  end.setHours(start.getHours() + DEFAULT_SLOT_HOURS)
  // The default slot stays on its own day, so a slot that would end after
  // midnight (23:00 start) is cut to the last minute of that day.
  if (end.getDate() !== start.getDate()) {
    end.setTime(lastMinuteOfDay(start).getTime())
  }
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}

/**
 * "New habit" seed: the next full hour, tracking on, repeating weekly on that
 * slot's local weekday.
 */
export function newHabitDefaults(): Partial<EventFormValues> {
  const range = nextFullHourRange()
  return {
    ...range,
    allDay: false,
    tracked: true,
    recurrence: { freq: 'weekly', weekdays: [new Date(range.startAt).getDay()] },
  }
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

function localMinuteOfDay(date: Date): number {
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
 * A time that reads as `stored` (the persisted row, not the dialog's seed, which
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
