'use client'

import * as React from 'react'
import { Calendar as CalendarIcon, Check, Lock, LockOpen } from 'lucide-react'
import {
  Button,
  ColorSwatchPicker,
  DatePicker,
  Input,
  Label,
  NumberInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  TaskTimeFields,
  Textarea,
  TimeInput,
  buildIso,
  toTimeSlot,
  type CalendarEventColor,
} from '@/lib/ui'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import type { SeriesFreq } from '@/lib/schemas/series'
import { sessionsPerWeek } from '@/lib/weekly-target'
import type { Visibility } from '@/lib/schemas/visibility'
import { MAX_WEEKLY_TARGET, MIN_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  REMIND_AT_START,
  REMIND_MINUTES_OPTIONS,
  type RemindMinutesBefore,
} from '@/lib/schemas/reminders'
import { dropBlankChecklistItems, findDetailsProblem, sameDetails } from '@/lib/detail-blocks-draft'
import { lastMinuteOfDay } from '@/lib/last-minute-of-day'
import { localWallClockMinutes } from '@/lib/local-wall-clock'
import { keptFixedLine } from '@/lib/kept-fixed-line'
import { loosensSharing } from '@/lib/sharing-strictness'
import { STAYS_PRIVATE_LINE } from '@/lib/stays-private-line'
import { cn } from '@/lib/utils'
import { FormSheet } from './form-sheet'
import { HIT_AREA_44_CLASS, HIT_AREA_CLASS } from '@/lib/hit-area'
import { templateEndTime, type MenuTemplate, type SaveTemplateResult } from '@/lib/event-templates'
import { DetailsEditor, type DetailsEditorError } from './details-editor'
import { useDiscardOnBack } from './discard-changes'
import { SaveAsTemplate } from './save-as-template'
import { SHARING_DISABLED_HINT, SharedToggle } from './shared-toggle'
import { RepeatOnDays } from './repeat-on-days'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { minutesToTimeString, timeStringToMinutes } from '@/lib/time-of-day'
import type { WallClockSlot } from '@/lib/wall-clock-slot'
import type { SeriesPatternLink } from '@/lib/series-pattern-words'
import { SeriesPopoverRow } from '@/components/calendar/series-popover-row'
import { BASE_SLOT, type DayVariant, type SeriesSlot } from '@/lib/schemas/series-variants'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { ownsAField, slotClash, slotsOnRuleDays, variantAt } from '@/lib/series-slots'
import {
  isValidDayLength,
  byDayAndSlot,
  PerDayFields,
  ruleDaysOf,
  variantsOnRuleDays,
  withSeededTimes,
} from './per-day-fields'
import { SeriesTimesFields } from './series-times-fields'

// ─── Public types ─────────────────────────────────────────────────────────────

/**
 * Native repeat configuration emitted alongside the event. Field naming mirrors
 * the series schema (`src/lib/schemas/series.ts`) so a later task (A7) can route
 * it straight to `createSeries`. Absent/null recurrence = a one-off event.
 */
export interface EventFormRecurrence {
  readonly freq: SeriesFreq
  /** Weekly only: selected weekdays, 0–6 Sun-first, non-empty. */
  readonly weekdays?: readonly number[]
  /** Monthly day-of-month mode (1–31) and yearly day-within-month. */
  readonly dayOfMonth?: number
  /** Monthly nth-weekday mode: 1–4, or -1 for "last". */
  readonly nthOrdinal?: number
  /** Monthly nth-weekday mode: weekday 0–6 Sun-first. */
  readonly nthWeekday?: number
  /** Yearly: month 1–12. */
  readonly month?: number
  /** Local date (YYYY-MM-DD) the series ends on, inclusive. Absent/null = no end. */
  readonly until?: string | null
}

export interface EventFormValues {
  readonly title: string
  /**
   * ISO instant, built via `buildIso` (local wall-clock). All-day events emit
   * real instants (00:00–23:59 of the picked local day). May be `null` only for
   * legacy rows persisted before all-day gained a date — editing such a row
   * seeds no date and requires re-picking one before Save enables.
   */
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
  /** Who can see this event/series when it surfaces on someone else's profile. */
  readonly visibility?: Visibility
  /**
   * Whether a viewer who sees the event in full also sees its location /
   * description (cybond-specs#8). Always emitted; seeded from the row in edit
   * mode, else from `shareDetailsByDefault`.
   */
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  /** Absent/null = one-off event. Present = the event is (or becomes) a series. */
  readonly recurrence?: EventFormRecurrence | null
  /**
   * Tracking (#798). Emitted only where the dialog shows the tracking fields
   * (`showTracking`). A series is tracked unless switched off; a one-off only
   * when switched on. `weeklyTarget` is null unless a tracked series sends it.
   */
  readonly tracked?: boolean
  readonly weeklyTarget?: number | null
  /**
   * Fixed (cybond-specs#9): can't be moved or resized. Always emitted. While on,
   * the time fields are read-only, so turning it off and changing the time
   * saves both in one payload (one `updateEvent` call).
   */
  readonly fixed?: boolean
  /**
   * The event's or series' detail blocks, in order, as the full list (validated
   * with `detailBlocksSchema` first); a seeded exercise block passes through
   * untouched unless removed. Create mode always emits it; edit mode emits it
   * only when the saved list differs from the baseline's (`baselineValues`), so an
   * untouched save never overwrites the stored list (which may have changed
   * since the dialog was seeded, or not have reached the seed yet).
   */
  readonly details?: readonly DetailBlock[]
  /**
   * Reminder lead time in minutes (cybond-specs#5); null = Off. Emitted only
   * while the "Remind me" select is shown — a tracked event or series, one with
   * an exercise block, or one seeded with a stored reminder — so a save where
   * it is hidden never touches the stored value.
   */
  readonly remindMinutesBefore?: RemindMinutesBefore | null
  /**
   * "Repeat on…" (cybond-specs#19): extra Sunday-first weekdays of the event's
   * own week, each saved as a separate one-off copy. Emitted only where
   * `showRepeatOn` is set, the event does not repeat, and a day is picked.
   * In `initialValues` it seeds the picked days.
   */
  readonly repeatOn?: readonly number[]
  /**
   * The typed times as a wall-clock slot (#609). Emitted only for a timed,
   * same-day slot whose typed start or end falls in a spring-forward gap:
   * `startAt`/`endAt` then resolve past the gap and no longer read back as typed
   * (02:30–03:00 on New York's change day builds 03:30–03:00 EDT). Its length is
   * always positive. A series rule is wall-clock time, so the series row
   * dialog's save, the create path (`toSeriesSubmitInput`) and the calendar's
   * "All in series" (`seriesScopeEdit`, #616) use it.
   * A one-off event can't be saved with such a time (#615): the form shows
   * "This time doesn't exist on this day." and Save stays disabled; a series
   * occurrence's "This event" is refused by the calendar instead (#616).
   * In `initialValues` it sets the hours shown, so a kept draft reads as typed.
   */
  readonly wallClockSlot?: WallClockSlot
  /**
   * "Uses gear" (#758): the series is an activity My gear files items under.
   * Emitted only where the switch is shown (`showUsesGear`, a repeating
   * series) and only when it differs from the baseline's (`baselineValues`), so an
   * untouched save never writes it.
   */
  readonly usesGear?: boolean
  /**
   * A series' per-weekday title, start and length (cybond-specs#46), listed
   * under "Per day" in a series edit. Emitted only while that section is shown
   * and only when it differs from the baseline's (`baselineValues`), as the full list
   * for the rule's days, a day left with nothing of its own dropped. The series
   * row's save does not send that list whole: `changedDayVariants`
   * (`use-row-actions.tsx`, #932) keeps the weekdays that differ from the list
   * the dialog opened with, and `updateSeries` merges them by weekday over the
   * stored ones. Absent, it keeps the stored list (less any day the rule no
   * longer runs).
   */
  readonly dayVariants?: readonly DayVariant[]
  /**
   * A daily or weekly series' extra times a day (cybond-specs#58), beside its
   * own start and length. Emitted only while "Times a day" is shown and only
   * when it differs from the baseline's, as the whole list, each time on days
   * the rule runs. Absent, it keeps the stored list.
   */
  readonly slots?: readonly SeriesSlot[]
  /**
   * The new series' id (#646). Emitted only by a create with a repeat: one id
   * per open dialog, the same on every Save, so a retry after a reply that was
   * lost when the create had already committed names the series it stored.
   */
  readonly seriesId?: string
  /**
   * "Keep private" is pressed: the save sends the private level the event
   * already has, so that it is recorded as the person's choice. Emitted only
   * while the control shows and Visibility still reads private.
   */
  readonly keepPrivate?: boolean
}

export interface EventFormDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onSubmit: (values: EventFormValues) => void
  readonly initialValues?: Partial<EventFormValues>
  /**
   * The STORED event or series an edit compares with, when `initialValues` is
   * not it: a draft kept after a refused save (#49) seeds the fields, but
   * details, Uses gear and Per day are sent only when they differ from this,
   * and Fixed counts as stored (time restore, series hint) from this. The time
   * counts as untouched only while it reads as this one. Omitted,
   * `initialValues` is both.
   */
  readonly baselineValues?: Partial<EventFormValues>
  /**
   * `initialValues` holds something typed that is stored nowhere: a draft kept
   * after a refused save (#49), or an edit begun in the calendar's popover. The
   * browser's Back then asks before it closes, with no field touched here (#799).
   */
  readonly openedUnsaved?: boolean
  /**
   * A new value says `initialValues` and `baselineValues` changed under the open
   * form. It takes each field that now means something else than what it shows,
   * and leaves the rest, focus and caret included, exactly as they are. A focused
   * hour or minute field is the exception: focus moves from it to the title.
   */
  readonly rebaseKey?: string
  /**
   * Told what Save would send, blank list items kept: once when first given,
   * then each time a field changes. Nothing while there is no date. A form
   * opened again over a later row keeps what was typed by it.
   */
  readonly onFieldsChange?: (values: EventFormValues) => void
  readonly isPending?: boolean
  /** Display event times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /**
   * Seeds the Visibility select in CREATE mode when `initialValues` carries no
   * `visibility` (the account's `calendarPrefs.defaultVisibility`). Ignored
   * whenever `initialValues.visibility` is present — an edit site's persisted
   * value always wins.
   */
  readonly defaultVisibility?: Visibility
  /**
   * The account's `calendarPrefs.shareDetailsByDefault`: seeds the Shared
   * toggles of the location and description wherever `initialValues` carries
   * no flag (create mode), and of every block added here, in either mode.
   * Default false — details start hidden.
   */
  readonly shareDetailsByDefault?: boolean
  /**
   * Dialog intent for the heading. When omitted, falls back to inferring from
   * `initialValues` (present → "Edit event"), preserved for back-compat.
   */
  readonly mode?: 'create' | 'edit'
  /** The edit is of a whole series, so the heading says so. */
  readonly editsSeries?: boolean
  /**
   * Hides the Repeat section at consumers whose submit path cannot persist a
   * rule — the plain-event edit sites (calendar popover edit, one-off event
   * edit). Default `true`. When `false`, the submitted payload omits the
   * `recurrence` key entirely rather than emitting it unused.
   */
  readonly showRecurrence?: boolean
  /**
   * Shows the tracking switch ("Track as a habit" while repeating, "Track this
   * event" for a one-off) and, for a tracked series, the "Weekly target" field.
   * Defaults to create mode only; the Events page's series edit site opts in.
   * When hidden, the payload omits `tracked` and `weeklyTarget` entirely.
   */
  readonly showTracking?: boolean
  /**
   * Shows the "Uses gear" switch (#758) while the event repeats. Only the
   * series edit site opts in: a one-off event gets no gear section, and a new
   * series starts unmarked (`createSeries` does not take the flag).
   */
  readonly showUsesGear?: boolean
  /**
   * Offers "Repeat on…" (cybond-specs#19) in create mode while Repeat is
   * "Does not repeat": extra weekdays of the event's week, each saved as its own
   * one-off copy (`toRepeatOnCreateInputs`). Default false; only callers that
   * submit through `createEvents` pass it.
   */
  readonly showRepeatOn?: boolean
  /**
   * A series edit only (#285, #481): how many of the series' upcoming
   * occurrences a rule change keeps, the ones fixed on their own and the ones
   * linked to Google. One or more shows "N occurrences are kept." beside Save;
   * the caller passes zero while its count is loading or failed.
   */
  readonly keptFixedCount?: number
  /**
   * An edit only (#444): the row came from Google Calendar and a change to it
   * there would rewrite it. While Fixed is off the form says so under the Fixed
   * switch; Google leaves a fixed row alone, so the note follows the switch.
   */
  readonly imported?: boolean
  /**
   * An edit only: the event is a moved session still at the import's default
   * level with none chosen for it, so Visibility gets "Keep private" beside it.
   */
  readonly offerKeepPrivate?: boolean
  /**
   * An edit only (#616): the row is an occurrence of a series, which the
   * calendar's edit dialog cannot tell from its hidden recurrence control. A
   * time typed in a spring-forward gap is then let through with its
   * `wallClockSlot`, for "All in series" to store as the rule's slot; the
   * calendar refuses it for "This event" with `TIME_GAP_ERROR`.
   */
  readonly seriesOccurrence?: boolean
  /**
   * An edit only: Google writes this row through its own active link (an
   * override or RDATE occurrence), so its edits are lost only to a change of
   * that one event, not to a series rebuild. Picks the one-off note over the
   * occurrence one; a series edit keeps the series note.
   */
  readonly importLinked?: boolean
  /**
   * The calendar's edit of a series occurrence (cybond-specs#46): the series'
   * pattern in words and its link, shown above the Title as the chip popover
   * shows them. Omitted, no line.
   */
  readonly seriesLink?: SeriesPatternLink
  /**
   * The person's own templates (cybond-specs#31), listed above the built-in
   * four in "Add from template". Picking one fills title, duration, color and
   * fresh-id blocks; nothing is written until Save.
   */
  readonly myTemplates?: readonly MenuTemplate[]
  /**
   * Saves the STORED event as a template under the given name ("Save as
   * template", edit mode only); the caller binds the event id. Omit it for an
   * event not yet saved: the action re-reads the event by id.
   */
  readonly onSaveAsTemplate?: (name: string) => Promise<SaveTemplateResult>
  /** Hands focus back to what opened the editor (`useReturnFocus`), when no Radix trigger did. */
  readonly onCloseAutoFocus?: (event: Event) => void
}

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_START_TIME = '09:00'
const DEFAULT_END_TIME = '10:00'
const ALL_DAY_START_TIME = '00:00'
const ALL_DAY_END_TIME = '23:59'
const DEFAULT_COLOR: CalendarEventColor = 'default'
// The shortest length "Per day" shows as the series' own while the end equals the start.
const MIN_DAY_LENGTH_MIN = 1
const MINUTES_PER_DAY = 24 * 60
const DEFAULT_VISIBILITY: Visibility = 'private'
// Per-detail sharing applies only where a viewer can see the event in full.
const SHARING_VISIBILITIES: ReadonlySet<Visibility> = new Set(['public', 'friends'])

const DAY_ABBR = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const
const DAY_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const
const WEEKDAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6]

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

/** Nth-weekday ordinal options: First–Fourth map 1–4; "Last" is -1. */
const ORDINAL_OPTIONS: ReadonlyArray<{ readonly label: string; readonly value: number }> = [
  { label: 'First', value: 1 },
  { label: 'Second', value: 2 },
  { label: 'Third', value: 3 },
  { label: 'Fourth', value: 4 },
  { label: 'Last', value: -1 },
]

/** Occurrence counts above this collapse to "Last" (-1) instead of a 5th ordinal. */
const MAX_NORMAL_ORDINAL = 4
const DAYS_PER_WEEK = 7
/** Convert a 0-based `Date#getMonth()` to a 1-based calendar month. */
const MONTH_OFFSET = 1

// ─── Recurrence helpers ─────────────────────────────────────────────────────

/** Which occurrence of its weekday `date` is within its month (1-based), capped to "Last" (-1). */
function computeDefaultOrdinal(date: Date): number {
  const occurrence = Math.floor((date.getDate() - 1) / DAYS_PER_WEEK) + 1
  return occurrence > MAX_NORMAL_ORDINAL ? -1 : occurrence
}

/** Local `YYYY-MM-DD` string from a `Date`'s local getters (never `toISOString`). */
function toLocalDateString(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + MONTH_OFFSET).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Parses a local `YYYY-MM-DD` string into a local-midnight `Date`. */
function parseLocalDateString(value: string): Date {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year!, month! - MONTH_OFFSET, day!)
}

// ─── Save-blocking reasons ──────────────────────────────────────────────────

// An end before the start ends the next day (#139); only an equal end is refused.
const TIME_ORDER_ERROR = "End time can't be the same as the start time."
const NEXT_DAY_HINT = 'Ends the next day'
/** A one-off time a spring-forward skips (#615); the calendar toasts it for "This event" (#616). */
export const TIME_GAP_ERROR = "This time doesn't exist on this day."
/** A ticked "Repeat on…" day whose copy's time a spring-forward skips (#624). */
function repeatOnGapError(day: number): string {
  return `This time doesn't exist on ${DAY_FULL[day]}.`
}
const BLOCKED_REASON = {
  title: 'Add a title to save.',
  date: 'Pick a date to save.',
  timeOrder: 'Fix the end time to save.',
  timeGap: 'Fix the time to save.',
  repeatOnGap: 'Fix the time or the days to save.',
  weekdays: 'Pick at least one repeat day.',
  dayLength: "Fix a day's length to save.",
  timeLength: "Fix a time's length to save.",
  timesClash: SERIES_SLOT_CLASH_ERROR,
  weeklyTarget: `Set a weekly target from ${MIN_WEEKLY_TARGET} to ${MAX_WEEKLY_TARGET}.`,
} as const

interface SaveBlockers {
  readonly titleMissing: boolean
  readonly dateMissing: boolean
  readonly timeOrderInvalid: boolean
  readonly timeInGap: boolean
  readonly repeatOnInGap: boolean
  readonly weekdaysMissing: boolean
  readonly dayLengthInvalid: boolean
  readonly timeLengthInvalid: boolean
  readonly timesClash: boolean
  readonly weeklyTargetInvalid: boolean
}

/** The first reason Save is blocked, in on-screen field order — null when it can submit. */
function saveBlockedReason(blockers: SaveBlockers): string | null {
  if (blockers.titleMissing) return BLOCKED_REASON.title
  if (blockers.dateMissing) return BLOCKED_REASON.date
  if (blockers.timeOrderInvalid) return BLOCKED_REASON.timeOrder
  if (blockers.timeInGap) return BLOCKED_REASON.timeGap
  if (blockers.repeatOnInGap) return BLOCKED_REASON.repeatOnGap
  if (blockers.weekdaysMissing) return BLOCKED_REASON.weekdays
  if (blockers.dayLengthInvalid) return BLOCKED_REASON.dayLength
  if (blockers.timeLengthInvalid) return BLOCKED_REASON.timeLength
  if (blockers.timesClash) return BLOCKED_REASON.timesClash
  if (blockers.weeklyTargetInvalid) return BLOCKED_REASON.weeklyTarget
  return null
}

function isValidWeeklyTarget(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isInteger(value) &&
    value >= MIN_WEEKLY_TARGET &&
    value <= MAX_WEEKLY_TARGET
  )
}

// ─── Remind me ──────────────────────────────────────────────────────────────

/** The "Remind me" select's value for "no reminder". */
const REMIND_OFF = 'off'

function remindLabel(minutes: RemindMinutesBefore): string {
  return minutes === REMIND_AT_START ? 'At start' : `${minutes} min before`
}

function parseRemindValue(value: string): RemindMinutesBefore | null {
  return value === REMIND_OFF ? null : (Number(value) as RemindMinutesBefore)
}

// ─── Fixed: the seeded time ─────────────────────────────────────────────────

const FIXED_HINT = 'Turn off Fixed to change the time'
/** What Google's next change to an imported row replaces (the sync's own field list). */
const GOOGLE_IMPORT_NOTE =
  'Imported from Google Calendar. A change to it there replaces the title, time, location and description here.'
/** An imported series: the sync also rewrites its repeat rule, end date and time zone. */
const GOOGLE_IMPORT_SERIES_NOTE =
  'Imported from Google Calendar. A change to it there replaces the title, time, location, description, repeat rule, end date and time zone here.'
/** An imported occurrence: a change to its series regenerates it, dropping the edits Google does not hold. */
const GOOGLE_IMPORT_OCCURRENCE_NOTE =
  'Imported from Google Calendar. A change to its series there regenerates this event, so edits made to it here can be lost.'
const FIXED_RESTORED_HINT = 'Time restored — turn off Fixed to change it'
// Owner ruling: a series' Fixed change also reaches its upcoming events.
const SERIES_FIXED_HINT = 'Upcoming events in this series will be fixed too.'
const SERIES_UNFIXED_HINT = 'Upcoming events in this series will be movable again.'

/**
 * The time and Repeat rule the dialog was seeded with. On a STORED-fixed event
 * or series, switching Fixed back on restores these, so the read-only fields
 * always show what will be saved (the callers send no time for it).
 */
interface SeededTime {
  readonly taskDate: Date | undefined
  readonly startTime: string
  readonly endTime: string
  readonly allDay: boolean
  readonly freq: SeriesFreq | 'none'
  readonly weekdays: readonly number[]
  readonly monthlyMode: 'day' | 'nth'
  readonly nthOrdinal: number | undefined
  readonly nthWeekday: number | undefined
  readonly untilDate: Date | undefined
}

/**
 * The day and hours to show for a draft holding a typed slot its day skips. The
 * instants then hold the moved time, so the hours come from the slot. A start moved
 * over midnight stands on the day after the picked one, so that day comes back too.
 */
function seedSlot(
  start: Date,
  slot: WallClockSlot,
): Pick<SeededTime, 'taskDate' | 'startTime' | 'endTime'> {
  const movedOverMidnight = timeStringToMinutes(toTimeSlot(start.toISOString())) < slot.startMinutes
  return {
    taskDate: new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() - (movedOverMidnight ? 1 : 0),
    ),
    startTime: minutesToTimeString(slot.startMinutes),
    endTime: minutesToTimeString((slot.startMinutes + slot.durationMin) % MINUTES_PER_DAY),
  }
}

function seedTime(initialValues: Partial<EventFormValues> | undefined): SeededTime {
  const startAt = initialValues?.startAt
  const recurrence = initialValues?.recurrence
  const start = startAt ? new Date(startAt) : undefined
  return {
    // Anchor on the instant's LOCAL calendar day (matching `toTimeSlot`'s local
    // read and `buildIso`'s local day-anchor on submit) — not its UTC day.
    taskDate: start ? new Date(start.getFullYear(), start.getMonth(), start.getDate()) : undefined,
    startTime: startAt ? toTimeSlot(startAt) : DEFAULT_START_TIME,
    endTime: initialValues?.endAt ? toTimeSlot(initialValues.endAt) : DEFAULT_END_TIME,
    allDay: initialValues?.allDay ?? false,
    ...(start && initialValues?.wallClockSlot ? seedSlot(start, initialValues.wallClockSlot) : {}),
    freq: recurrence?.freq ?? 'none',
    weekdays: recurrence?.weekdays ?? [],
    monthlyMode: recurrence?.nthOrdinal !== undefined ? 'nth' : 'day',
    nthOrdinal: recurrence?.nthOrdinal,
    nthWeekday: recurrence?.nthWeekday,
    untilDate: recurrence?.until ? parseLocalDateString(recurrence.until) : undefined,
  }
}

function sameDate(a: Date | undefined, b: Date | undefined): boolean {
  return a?.getTime() === b?.getTime()
}

function sortedKey(days: readonly number[]): string {
  return [...days].sort((x, y) => x - y).join()
}

/** `typed` while it reads as `next` once trimmed, else `next`. */
function sameText(typed: string, next: string | null | undefined): string {
  return typed.trim() === (next ?? '').trim() ? typed : (next ?? '')
}

/** `typed` while it holds what `next` does, else `next`. */
function sameJson<Value>(typed: Value, next: Value): Value {
  return JSON.stringify(typed) === JSON.stringify(next) ? typed : next
}

function sameTime(a: SeededTime, b: SeededTime): boolean {
  return (
    sameDate(a.taskDate, b.taskDate) &&
    a.startTime === b.startTime &&
    a.endTime === b.endTime &&
    a.allDay === b.allDay &&
    a.freq === b.freq &&
    sortedKey(a.weekdays) === sortedKey(b.weekdays) &&
    a.monthlyMode === b.monthlyMode &&
    a.nthOrdinal === b.nthOrdinal &&
    a.nthWeekday === b.nthWeekday &&
    sameDate(a.untilDate, b.untilDate)
  )
}

/**
 * Whether the typed end falls on the day after the picked one (#139): the form
 * has one date, so an end before the start ends the next day. Times are
 * zero-padded 24h `HH:MM` slots, so string order is time order.
 */
function endsNextDay(startTime: string, endTime: string, allDay: boolean): boolean {
  return !allDay && endTime < startTime
}

/**
 * Whether a stored timed row ends on the local day after its start (#139). The
 * untouched fields of a row over a day long, or of a fall-back night whose end
 * reads before its start, would say "next day" by clock order alone; the
 * stored instants say where it really ends, and an untouched save keeps them.
 */
function storedEndsNextDay(startAt: string, endAt: string, allDay: boolean): boolean {
  const start = new Date(startAt)
  const dayAfter = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
  const end = new Date(endAt)
  return !allDay && sameDate(new Date(end.getFullYear(), end.getMonth(), end.getDate()), dayAfter)
}

/** The typed wall-clock length in minutes: zero for an end equal to the start. */
function typedLengthMinutes(startTime: string, endTime: string): number {
  const length = timeStringToMinutes(endTime) - timeStringToMinutes(startTime)
  return length < 0 ? length + MINUTES_PER_DAY : length
}

/** The end `length` minutes of the clock after `startTime`, over midnight too. */
function timeAfter(startTime: string, length: number): string {
  return minutesToTimeString((timeStringToMinutes(startTime) + length) % MINUTES_PER_DAY)
}

/** The times before a moved start first carried the end, and the end it left. */
interface CarriedEnd {
  readonly startTime: string
  readonly endTime: string
  readonly movedTo: string
}

/**
 * The typed slot when a typed time does not exist on its day (#609), else null:
 * `buildIso` resolves a time in a spring-forward gap past the gap, so the
 * instant reads back as a different time than the one typed. Null too for an
 * all-day value (its edge times are not typed) and when the typed end equals
 * the typed start, so the length is always positive (an overnight end adds a day).
 */
function gapSlot(
  startAt: string,
  endAt: string,
  startTime: string,
  endTime: string,
  allDay: boolean,
): WallClockSlot | null {
  if (allDay) return null
  if (toTimeSlot(startAt) === startTime && toTimeSlot(endAt) === endTime) return null
  const durationMin = typedLengthMinutes(startTime, endTime)
  return durationMin > 0 ? { startMinutes: timeStringToMinutes(startTime), durationMin } : null
}

/** The instants Save sends for the picked day, and the typed slot when it is in a gap. */
interface BuiltTime {
  readonly startAt: string
  readonly endAt: string
  readonly slot: WallClockSlot | null
}

function buildTime(date: Date, startTime: string, endTime: string, allDay: boolean): BuiltTime {
  const shownStart = allDay ? ALL_DAY_START_TIME : startTime
  const shownEnd = allDay ? ALL_DAY_END_TIME : endTime
  const startAt = buildIso(date, shownStart)
  const endDate = endsNextDay(startTime, endTime, allDay)
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)
    : date
  const endAt = allDay ? lastMinuteOfDay(date).toISOString() : buildIso(endDate, shownEnd)
  return { startAt, endAt, slot: gapSlot(startAt, endAt, shownStart, shownEnd, allDay) }
}

/**
 * The first ticked "Repeat on…" weekday whose copy's typed start or end does not
 * exist on its own day (#624), else null. `toRepeatOnCreateInputs` keeps the
 * typed time on each weekday of the picked day's Sunday-first week, so a copy on
 * a spring-forward day would land up to an hour later than typed, like a one-off
 * typed in the gap (#615). Checked through the same `buildTime` as the picked day.
 */
function firstRepeatOnGapDay(
  date: Date,
  days: readonly number[],
  startTime: string,
  endTime: string,
  allDay: boolean,
): number | null {
  const gapDay = days.find((day) => {
    const copyDate = new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate() + day - date.getDay(),
    )
    return buildTime(copyDate, startTime, endTime, allDay).slot !== null
  })
  return gapDay ?? null
}

// ─── Component ────────────────────────────────────────────────────────────────

// The library DatePicker trigger's look, for the labelled trigger below.
const DATE_TRIGGER_CLASS =
  'border-input bg-surface ring-offset-background hover:bg-item-hover focus-visible:ring-ring inline-flex min-w-[176px] items-center gap-2 rounded-md border px-3 py-2 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50'

interface LabelledDatePickerProps {
  readonly id: string
  readonly label: string
  readonly placeholder: string
  readonly value: Date | undefined
  readonly onValueChange?: (date: Date | undefined) => void
  readonly disabled?: boolean
}

/**
 * The library `DatePicker` with its visible label wired to the trigger. The
 * library's own trigger takes no id and names itself by `aria-label` (the date
 * alone), so a `<label for>` cannot reach it; this trigger carries the id and is
 * named "<label> <date>" via `aria-labelledby` (the label, then its date text).
 */
function LabelledDatePicker({
  id,
  label,
  placeholder,
  value,
  onValueChange,
  disabled,
}: LabelledDatePickerProps): React.JSX.Element {
  const labelId = `${id}-label`
  const valueId = `${id}-value`
  return (
    <div className="flex flex-col gap-1.5">
      <Label id={labelId} htmlFor={id}>
        {label}
      </Label>
      <DatePicker
        value={value}
        onValueChange={onValueChange}
        placeholder={placeholder}
        disabled={disabled}
        renderTrigger={({ label: text }) => (
          <button
            type="button"
            id={id}
            disabled={disabled}
            aria-labelledby={`${labelId} ${valueId}`}
            className={DATE_TRIGGER_CLASS}
          >
            <CalendarIcon className="text-accent-text h-4 w-4 shrink-0" aria-hidden="true" />
            <span
              id={valueId}
              className={value ? 'flex-1 text-left' : 'text-muted-foreground flex-1 text-left'}
            >
              {text}
            </span>
          </button>
        )}
      />
    </div>
  )
}

interface FixedTimeFieldsProps {
  readonly date: Date | undefined
  readonly startTime: string
  readonly onStartTimeChange: (time: string) => void
  readonly endTime: string
  readonly onEndTimeChange: (time: string) => void
  readonly allDay: boolean
  readonly use24h: boolean
  /** The ids of the inline time error and the next-day hint, when shown: they describe the times. */
  readonly describedBy?: string | undefined
}

/**
 * The time fields, read-only, while Fixed is on (cybond-specs#9). The library's
 * `TaskTimeFields` takes no `disabled`, so this renders the same library
 * `DatePicker` and `TimeInput` it composes, with their own `disabled` prop (the
 * only read-only mode they offer). Focus is never on them when they become
 * read-only: the Fixed switch holds it, and its hint says how to unlock them.
 */
function FixedTimeFields({
  date,
  startTime,
  onStartTimeChange,
  endTime,
  onEndTimeChange,
  allDay,
  use24h,
  describedBy,
}: FixedTimeFieldsProps): React.JSX.Element {
  const dateId = React.useId()
  return (
    <div className="flex flex-col gap-4">
      <LabelledDatePicker
        id={dateId}
        label="Date"
        placeholder="Pick a date"
        value={date}
        disabled
      />
      {!allDay && (
        <>
          <div className="flex flex-col gap-1.5">
            <Label>Start time</Label>
            <TimeInput
              label="Start time"
              value={startTime}
              onChange={onStartTimeChange}
              use24h={use24h}
              size="md"
              disabled
              aria-describedby={describedBy}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>End time</Label>
            <TimeInput
              label="End time"
              value={endTime}
              onChange={onEndTimeChange}
              use24h={use24h}
              size="md"
              disabled
              aria-describedby={describedBy}
            />
          </div>
        </>
      )}
    </div>
  )
}

export function EventFormDialog({
  open,
  onOpenChange,
  onSubmit,
  initialValues,
  baselineValues,
  openedUnsaved = false,
  rebaseKey,
  onFieldsChange,
  isPending = false,
  use24h = false,
  mode,
  editsSeries = false,
  showRecurrence = true,
  showTracking = mode === 'create',
  showUsesGear = false,
  showRepeatOn = false,
  defaultVisibility,
  shareDetailsByDefault = false,
  keptFixedCount = 0,
  imported = false,
  offerKeepPrivate = false,
  seriesOccurrence = false,
  importLinked = false,
  seriesLink,
  myTemplates,
  onSaveAsTemplate,
  onCloseAutoFocus,
}: EventFormDialogProps): React.JSX.Element {
  const [title, setTitle] = React.useState(initialValues?.title ?? '')

  // What every "did it change" check reads: the stored row, never a kept draft (#49).
  const baseline = baselineValues ?? initialValues
  // Captured once: callers conditional-mount the dialog per open. `seeded` is
  // the stored time (restored by Fixed, compared for "untouched"); `shown` is
  // what the fields open on.
  const [seeded, setSeeded] = React.useState(() => seedTime(baseline))
  const [shown] = React.useState(() => seedTime(initialValues))
  // One per open dialog: the create dialogs mount per open (#646).
  const [newSeriesId] = React.useState(() => crypto.randomUUID())
  const [taskDate, setTaskDate] = React.useState<Date | undefined>(shown.taskDate)
  const [startTime, setStartTime] = React.useState<string>(shown.startTime)
  const [endTime, setEndTime] = React.useState<string>(shown.endTime)
  // An end the person typed is theirs: a later start never moves it.
  const endTypedRef = React.useRef(false)
  const carriedEndRef = React.useRef<CarriedEnd | null>(null)
  const [color, setColor] = React.useState<CalendarEventColor>(
    (initialValues?.color as CalendarEventColor | undefined) ?? DEFAULT_COLOR,
  )
  const [visibility, setVisibility] = React.useState<Visibility>(
    initialValues?.visibility ?? defaultVisibility ?? DEFAULT_VISIBILITY,
  )
  const [keepPrivate, setKeepPrivate] = React.useState(initialValues?.keepPrivate ?? false)
  // Held from the opening, as the select's value is: a refresh under the open
  // dialog takes neither the control nor a press away. A kept draft that had it
  // pressed offers it again.
  const [keepPrivateOffered] = React.useState(offerKeepPrivate || keepPrivate)
  const keepPrivateShown = keepPrivateOffered && visibility === 'private'
  const [location, setLocation] = React.useState(initialValues?.location ?? '')
  const [description, setDescription] = React.useState(initialValues?.description ?? '')
  const [allDay, setAllDay] = React.useState(shown.allDay)
  const [fixed, setFixed] = React.useState(initialValues?.fixed ?? false)
  // Whether the latest switch-on of Fixed restored the seeded time (hint text).
  const [timeRestored, setTimeRestored] = React.useState(false)
  const [locationVisible, setLocationVisible] = React.useState(
    initialValues?.locationVisible ?? shareDetailsByDefault,
  )
  const [descriptionVisible, setDescriptionVisible] = React.useState(
    initialValues?.descriptionVisible ?? shareDetailsByDefault,
  )

  // ── Repeat (recurrence) ─────────────────────────────────────────────────
  const [freq, setFreq] = React.useState<SeriesFreq | 'none'>(shown.freq)
  const [weekdays, setWeekdays] = React.useState<number[]>(() => [...shown.weekdays])
  const [monthlyMode, setMonthlyMode] = React.useState<'day' | 'nth'>(shown.monthlyMode)
  const [nthOrdinal, setNthOrdinal] = React.useState<number | undefined>(shown.nthOrdinal)
  const [nthWeekday, setNthWeekday] = React.useState<number | undefined>(shown.nthWeekday)
  const [untilDate, setUntilDate] = React.useState<Date | undefined>(shown.untilDate)
  // "Per day" (cybond-specs#46): the series' own days, kept as the full stored list.
  const seededVariants = baseline?.dayVariants ?? []
  const [dayVariants, setDayVariants] = React.useState<readonly DayVariant[]>(
    () => initialValues?.dayVariants ?? [],
  )
  // "Times a day" (cybond-specs#58), kept as the full stored list too.
  const seededSlots = baseline?.slots ?? []
  const [slots, setSlots] = React.useState<readonly SeriesSlot[]>(() => initialValues?.slots ?? [])
  // "Repeat on…" extra weekdays (cybond-specs#19); kept while hidden, sent only while shown.
  // Seeded from `initialValues`, so a draft kept after a failed save (#49) keeps its days.
  const [repeatOn, setRepeatOn] = React.useState<number[]>(() =>
    [...(initialValues?.repeatOn ?? [])].sort((a, b) => a - b),
  )

  // ── Habit tracking ──────────────────────────────────────────────────────
  // #798: until the person flips the switch (or the dialog is seeded with a value), tracking
  // follows Repeat: a series is tracked, a one-off is not.
  const [tracked, setTracked] = React.useState(initialValues?.tracked ?? shown.freq !== 'none')
  const [trackedTouched, setTrackedTouched] = React.useState(initialValues?.tracked !== undefined)
  // undefined = not typed yet: the field shows (and submits) the rule's
  // sessions per week, following Repeat edits until the user types a value.
  const [typedTarget, setTypedTarget] = React.useState<number | undefined>(
    initialValues?.weeklyTarget ?? undefined,
  )
  const [targetTyped, setTargetTyped] = React.useState(
    initialValues?.weeklyTarget !== undefined && initialValues.weeklyTarget !== null,
  )
  const weeklyTarget = targetTyped ? typedTarget : sessionsPerWeek(freq, weekdays)
  const repeats = freq !== 'none'
  const isTracked = showTracking && tracked
  // A habit is a tracked SERIES: only it has a weekly target.
  const isHabit = isTracked && repeats

  // ── Uses gear (#758) ────────────────────────────────────────────────────
  const seededUsesGear = baseline?.usesGear ?? false
  const [usesGear, setUsesGear] = React.useState(initialValues?.usesGear ?? false)
  // Offered only while the event repeats: a one-off gets no gear section.
  const usesGearShown = showUsesGear && freq !== 'none'

  // ── Details ─────────────────────────────────────────────────────────────
  const [details, setDetails] = React.useState<readonly DetailBlock[]>(
    () => initialValues?.details ?? [],
  )
  // Captured once, like `seeded`: a refresh behind the open form (a check-in moving the
  // plan on) would otherwise read as an edit and send the list the form opened with.
  const [storedDetails, setStoredDetails] = React.useState<readonly DetailBlock[]>(
    () => baseline?.details ?? [],
  )
  // The sharing the form opened with. Read by a series edit alone, which opens on the stored row.
  const [openedSharing, setOpenedSharing] = React.useState(() => ({
    visibility,
    locationVisible,
    descriptionVisible,
    details: storedDetails,
  }))
  const [detailsError, setDetailsError] = React.useState<DetailsEditorError | null>(null)
  const errorCountRef = React.useRef(0)

  // ── Remind me (cybond-specs#5) ──────────────────────────────────────────
  const [remindMinutesBefore, setRemindMinutesBefore] = React.useState<RemindMinutesBefore | null>(
    initialValues?.remindMinutesBefore ?? null,
  )
  // Offered for tracked events and exercise sessions, and wherever a reminder
  // is already stored (so it can be turned off). A seeded-tracked event counts
  // only where the form hides tracking (a tracked occurrence); elsewhere the
  // live switch alone decides (#798: a one-off can be tracked too), so a new
  // event loses it when switched off.
  const showReminder =
    isTracked ||
    (!showTracking && baseline?.tracked === true) ||
    details.some((block) => block.kind === 'exercise') ||
    baseline?.remindMinutesBefore != null

  // What the browser's Back would lose (#799): every field's value, without the
  // parts of a repeat rule that are not in force (switching Repeat on and off
  // again changes nothing). Compared with what the form opened on.
  const draftKey = JSON.stringify({
    title,
    taskDate,
    startTime,
    endTime,
    allDay,
    color,
    visibility,
    keepPrivate,
    location,
    locationVisible,
    description,
    descriptionVisible,
    fixed,
    freq,
    weekdays: freq === 'weekly' ? sortedKey(weekdays) : null,
    monthly: freq === 'monthly' && monthlyMode === 'nth' ? [nthOrdinal, nthWeekday] : null,
    untilDate: repeats ? untilDate : null,
    dayVariants,
    repeatOn,
    tracked,
    weeklyTarget: isHabit ? weeklyTarget : null,
    usesGear,
    details,
    remindMinutesBefore,
    slots,
  })
  const [openedDraftKey] = React.useState(draftKey)
  const discardQuestion = useDiscardOnBack({
    open,
    changed: openedUnsaved || draftKey !== openedDraftKey,
    onClose: () => onOpenChange(false),
  })

  // A time field keeps its own text, so one left mid-type is replaced.
  const [timeFieldsKey, setTimeFieldsKey] = React.useState(0)

  function rebase(next: Partial<EventFormValues>): void {
    // A focused time segment reports its text on blur, so it is left first. The
    // times that report sets are replaced below, and it is no typed end.
    if (document.activeElement?.matches('input[role="spinbutton"]')) {
      const endTyped = endTypedRef.current
      const carried = carriedEndRef.current
      document.getElementById(titleId)!.focus()
      endTypedRef.current = endTyped
      carriedEndRef.current = carried
      // Only here: otherwise the other controls of a time field may hold focus.
      setTimeFieldsKey((key) => key + 1)
    }
    const time = seedTime(next)
    setSeeded(seedTime(baseline))
    setStoredDetails(baseline?.details ?? [])
    setOpenedSharing({
      visibility: baseline?.visibility ?? defaultVisibility ?? DEFAULT_VISIBILITY,
      locationVisible: baseline?.locationVisible ?? shareDetailsByDefault,
      descriptionVisible: baseline?.descriptionVisible ?? shareDetailsByDefault,
      details: baseline?.details ?? [],
    })
    // What typing set here stays only with the times it was set on.
    const startKept = time.startTime === startTime
    const endKept = time.endTime === endTime
    if (!endKept) endTypedRef.current = false
    if (!startKept || !endKept) carriedEndRef.current = null
    if (!startKept || !endKept || next.fixed !== true) setTimeRestored(false)
    setTitle(next.title ?? '')
    setLocation((typed) => sameText(typed, next.location))
    setDescription((typed) => sameText(typed, next.description))
    setTaskDate((typed) => (sameDate(typed, time.taskDate) ? typed : time.taskDate))
    setStartTime(time.startTime)
    setEndTime(time.endTime)
    setAllDay(time.allDay)
    setFreq(time.freq)
    setWeekdays((typed) =>
      sortedKey(typed) === sortedKey(time.weekdays) ? typed : [...time.weekdays],
    )
    setMonthlyMode(time.monthlyMode)
    setNthOrdinal(time.nthOrdinal)
    setNthWeekday(time.nthWeekday)
    setUntilDate((typed) => (sameDate(typed, time.untilDate) ? typed : time.untilDate))
    setColor((next.color as CalendarEventColor | null | undefined) ?? DEFAULT_COLOR)
    setVisibility((shownNow) => next.visibility ?? shownNow)
    setLocationVisible((shownNow) => next.locationVisible ?? shownNow)
    setDescriptionVisible((shownNow) => next.descriptionVisible ?? shownNow)
    setFixed(next.fixed ?? false)
    setTracked((shownNow) => next.tracked ?? shownNow)
    if (next.tracked !== undefined) setTrackedTouched(true)
    // No target of the row's own: the field goes back to following the rule.
    // One of its own stays whatever the rule it lands beside counts.
    if (next.weeklyTarget != null) {
      handleTargetChange(next.weeklyTarget)
    } else if (typedTarget !== undefined) {
      setTargetTyped(false)
    }
    setUsesGear((shownNow) => next.usesGear ?? shownNow)
    setDayVariants((typed) => sameJson(typed, next.dayVariants ?? []))
    setSlots((typed) => sameJson(typed, next.slots ?? []))
    setDetails((typed) => (sameDetails(typed, next.details ?? []) ? typed : (next.details ?? [])))
    setRemindMinutesBefore(next.remindMinutesBefore ?? null)
  }

  // The row changed under the open form (`rebaseKey`), taken before paint. In
  // an effect, so these updates are queued after any a field made: one made
  // during render can be applied ahead of them. Text that differs by outer
  // spaces alone is the same, as a save trims it.
  const rebasedKeyRef = React.useRef(rebaseKey)
  React.useLayoutEffect(() => {
    if (rebaseKey === rebasedKeyRef.current) return
    rebasedKeyRef.current = rebaseKey
    rebase(initialValues ?? {})
  })

  function handleDetailsChange(next: DetailBlock[]): void {
    setDetails(next)
    // Any edit hides a stale error: it named the list as it was at the failed save.
    setDetailsError(null)
  }

  /** A picked template of mine: its blocks were appended by the editor; fill the rest. */
  function applyTemplate(template: MenuTemplate): void {
    setTitle(template.title)
    setColor((template.color as CalendarEventColor | null) ?? DEFAULT_COLOR)
    // An all-day template makes the event all-day (#368), unless Fixed is on: Fixed
    // locks All day, so the event keeps its time. An all-day event keeps its whole
    // day; a timed one takes the template's length, unless it is stored fixed and
    // Fixed is still on: Save then sends no time, so the read-only fields keep
    // showing the stored one.
    if (template.allDay) {
      if (!fixed) setAllDay(true)
    } else if (!allDay && !(storedFixed && fixed)) {
      setEndTime(templateEndTime(startTime, template.durationMinutes))
    }
  }

  function handleTrackedChange(checked: boolean): void {
    setTrackedTouched(true)
    setTracked(checked)
  }

  function handleTargetChange(value: number | undefined): void {
    setTargetTyped(true)
    setTypedTarget(value)
  }

  const anchor = taskDate ?? new Date()

  const isEdit = mode ? mode === 'edit' : initialValues !== undefined
  const repeatOnShown = showRepeatOn && !isEdit && showRecurrence && freq === 'none'
  const editedThing = editsSeries ? 'series' : 'event'
  const dialogTitle = isEdit
    ? `Edit ${editedThing}`
    : initialValues?.tracked === true
      ? 'New habit'
      : 'New event'

  const formId = React.useId()
  const keepPrivateHintId = `${formId}-keep-private`
  const titleId = React.useId()
  const dateFieldId = React.useId()
  const repeatId = React.useId()
  const visibilityId = React.useId()
  const monthlyModeId = React.useId()
  const untilId = React.useId()
  const trackedId = React.useId()
  const usesGearId = React.useId()
  const fixedId = React.useId()
  const fixedHintId = React.useId()
  const seriesFixedHintId = React.useId()
  const importNoteId = React.useId()
  const targetId = React.useId()
  const remindId = React.useId()
  const sharingHintId = React.useId()
  // While Busy or Private nothing is shown to anyone, so the toggles are
  // aria-disabled with one hint; their values are kept and still submitted.
  const sharingDisabledHintId = SHARING_VISIBILITIES.has(visibility) ? null : sharingHintId

  // A stored-fixed row (edit mode, seeded fixed) sends no time while it stays
  // fixed, so switching Fixed back on puts the seeded time and rule back: the
  // read-only fields then show exactly what is saved. A row stored NOT fixed
  // keeps the edited time — its save sends the time with fixed:true.
  const storedFixed = isEdit && baseline?.fixed === true
  // Only an existing series has occurrences a Fixed change reaches (updateSeries
  // sets the flag on its future pending ones); only its edit seeds a recurrence.
  const isSeriesEdit = isEdit && baseline?.recurrence != null
  const seriesFixedChanged = isSeriesEdit && fixed !== (baseline?.fixed ?? false)
  // Google rewrites an imported row only while it is not fixed (#444).
  const isImportedEdit = isEdit && imported
  const importNoteShown = isImportedEdit && !fixed
  const importNote = isSeriesEdit
    ? GOOGLE_IMPORT_SERIES_NOTE
    : seriesOccurrence && !importLinked
      ? GOOGLE_IMPORT_OCCURRENCE_NOTE
      : GOOGLE_IMPORT_NOTE
  const fixedSwitchDescribedBy =
    [
      fixed ? fixedHintId : null,
      seriesFixedChanged ? seriesFixedHintId : null,
      importNoteShown ? importNoteId : null,
    ]
      .filter((id) => id !== null)
      .join(' ') || undefined

  function handleFixedChange(next: boolean): void {
    setFixed(next)
    setTimeRestored(false)
    if (!next || !storedFixed) return
    // The days' own starts and lengths are time too: back as stored, titles kept.
    setDayVariants((draft) => withSeededTimes(draft, seededVariants))
    setSlots(seededSlots)
    const current: SeededTime = {
      taskDate,
      startTime,
      endTime,
      allDay,
      freq,
      weekdays,
      monthlyMode,
      nthOrdinal,
      nthWeekday,
      untilDate,
    }
    if (sameTime(current, seeded)) return
    setTaskDate(seeded.taskDate)
    setStartTime(seeded.startTime)
    setEndTime(seeded.endTime)
    setAllDay(seeded.allDay)
    setFreq(seeded.freq)
    setWeekdays([...seeded.weekdays])
    setMonthlyMode(seeded.monthlyMode)
    setNthOrdinal(seeded.nthOrdinal)
    setNthWeekday(seeded.nthWeekday)
    setUntilDate(seeded.untilDate)
    setTimeRestored(true)
  }
  const colorLabelId = React.useId()
  const blockedReasonId = React.useId()
  const keptFixedLineId = React.useId()
  const staysPrivateLineId = React.useId()
  const timeErrorId = React.useId()
  const nextDayHintId = React.useId()

  // Untouched edit fields describe the stored instants, which the save keeps.
  const timeUntouched =
    isEdit &&
    sameDate(taskDate, seeded.taskDate) &&
    startTime === seeded.startTime &&
    endTime === seeded.endTime &&
    allDay === seeded.allDay
  const keptTime =
    timeUntouched && baseline?.startAt && baseline.endAt
      ? { startAt: baseline.startAt, endAt: baseline.endAt }
      : null
  const nextDay = keptTime
    ? storedEndsNextDay(keptTime.startAt, keptTime.endAt, allDay)
    : endsNextDay(startTime, endTime, allDay)
  // An end before the start ends the next day (#139); an end typed equal to the
  // start can never be valid. A stored row can read so (it ends when it starts, or
  // a day or more later): there is nothing to fix while its time is untouched, or
  // while it is stored fixed and stays fixed, since that save sends no time.
  const endIsStart = !allDay && endTime === startTime
  const timeOrderInvalid = !(storedFixed && fixed) && keptTime === null && endIsStart
  const shownLengthMinutes =
    keptTime !== null && endIsStart
      ? localWallClockMinutes(keptTime.startAt, keptTime.endAt)
      : typedLengthMinutes(startTime, endTime)
  const built = taskDate ? buildTime(taskDate, startTime, endTime, allDay) : null
  // A series stores a typed slot in a spring-forward gap as typed (#609), but a
  // one-off event is just its instants, which would land up to an hour later
  // than typed (#615): it can't be saved there. Exempt like the order check,
  // and for a series occurrence, whose "All in series" stores the slot (#616).
  const keepsSlot = (showRecurrence && freq !== 'none') || seriesOccurrence
  const timeInGap = !keepsSlot && !(storedFixed && fixed) && built?.slot != null
  // Each ticked "Repeat on…" copy is a one-off on its own day, refused the same way (#624).
  const repeatOnGapDay =
    repeatOnShown && taskDate
      ? firstRepeatOnGapDay(taskDate, repeatOn, startTime, endTime, allDay)
      : null
  // Shown only when no error about the picked day's own time comes first.
  const repeatOnError =
    !timeOrderInvalid && !timeInGap && repeatOnGapDay !== null
      ? repeatOnGapError(repeatOnGapDay)
      : null
  const timeError = timeOrderInvalid ? TIME_ORDER_ERROR : timeInGap ? TIME_GAP_ERROR : repeatOnError
  // What describes the time fields, in the order they show: the next-day hint, then the error.
  const timeDescribedBy =
    [nextDay ? nextDayHintId : null, timeError !== null ? timeErrorId : null]
      .filter((id) => id !== null)
      .join(' ') || undefined
  const nextDayHint = nextDay && (
    <p id={nextDayHintId} className="text-muted-foreground text-sm">
      {NEXT_DAY_HINT}
    </p>
  )
  // A start moved to the end or past it takes the end along, at the same length.
  // Measured from the times before the first move, since a time is typed hour
  // then minute, and each is a move. An end already on the next day stays.
  function handleStartTimeChange(next: string): void {
    setStartTime(next)
    if (next === startTime || endTypedRef.current) return
    const carried = carriedEndRef.current
    // Another end than the one left here (a template, Fixed) starts over.
    const from = carried?.movedTo === endTime ? carried : { startTime, endTime }
    if (from !== carried && (nextDay || endTime <= startTime)) return
    const movedTo =
      next < from.endTime
        ? from.endTime
        : timeAfter(next, typedLengthMinutes(from.startTime, from.endTime))
    carriedEndRef.current = { startTime: from.startTime, endTime: from.endTime, movedTo }
    setEndTime(movedTo)
  }

  // A time field reports on blur too, changed or not.
  function handleEndTimeChange(next: string): void {
    if (next !== endTime) endTypedRef.current = true
    setEndTime(next)
  }

  // "Per day" (cybond-specs#46): a series edit lists the days of its rule that
  // have their own title, start or length, and offers the rest to add (#888).
  // What a day leaves empty is the series'.
  const ruleDays = ruleDaysOf(freq, weekdays)
  const ruleVariants = variantsOnRuleDays(dayVariants, freq, weekdays)
  const perDayShown = isSeriesEdit && showRecurrence && ruleDays.length > 0
  const savedVariants = ruleVariants.filter(ownsAField)
  const variantsChanged =
    perDayShown &&
    JSON.stringify(savedVariants) !==
      JSON.stringify(variantsOnRuleDays(seededVariants, freq, weekdays))
  // A listed day's typed length must be whole minutes in range (#888); an
  // all-day series shows no length, so its stored one blocks nothing.
  const dayLengthInvalid =
    perDayShown &&
    !allDay &&
    ruleVariants.some((v) => v.durationMin !== undefined && !isValidDayLength(v.durationMin))
  // The extra times of a daily or weekly series, in a new one too; an all-day
  // series has no time to add to.
  const timesShown = showRecurrence && ruleDays.length > 0 && !allDay
  const ruleSlots = slotsOnRuleDays(slots, ruleDays)
  const slotsChanged =
    timesShown &&
    JSON.stringify(ruleSlots) !== JSON.stringify(slotsOnRuleDays(seededSlots, ruleDays))
  const baseTimes = {
    title,
    startMinutes: timeStringToMinutes(startTime),
    durationMin: Math.max(MIN_DAY_LENGTH_MIN, shownLengthMinutes),
  }
  const timesClash =
    timesShown &&
    slotClash({
      ...baseTimes,
      freq: freq === 'daily' ? 'daily' : 'weekly',
      weekdays,
      slots: ruleSlots,
      dayVariants: ruleVariants,
    }) !== null
  const blockedReason = saveBlockedReason({
    titleMissing: title.trim() === '',
    dateMissing: !taskDate,
    timeOrderInvalid,
    timeInGap,
    repeatOnInGap: repeatOnGapDay !== null,
    weekdaysMissing: freq === 'weekly' && weekdays.length === 0,
    dayLengthInvalid,
    timeLengthInvalid: timesShown && ruleSlots.some((s) => !isValidDayLength(s.durationMin)),
    timesClash,
    weeklyTargetInvalid: isHabit && !isValidWeeklyTarget(weeklyTarget),
  })
  // What a rule change keeps (#285): only an existing series has occurrences.
  const keptLine = isSeriesEdit ? keptFixedLine(keptFixedCount) : null
  // What the save opens on the series, "Per day" aside: it edits no block's Shared.
  const opensSeries =
    isSeriesEdit &&
    loosensSharing(openedSharing, { visibility, locationVisible, descriptionVisible, details })

  /**
   * The listed days' edits into the full list, in weekday order: a day off the
   * rule now keeps its fields, and a day added (#888) joins it.
   */
  function handleDayVariantsChange(next: readonly DayVariant[]): void {
    setDayVariants((all) =>
      [
        ...all.filter((v) => variantAt(next, v.weekday, v.slot ?? BASE_SLOT) === undefined),
        ...next,
      ].sort(byDayAndSlot),
    )
  }

  /** The extra times as edited; a removed one takes its weekdays' own fields with it. */
  function handleSlotsChange(next: readonly SeriesSlot[]): void {
    setSlots(next)
    setDayVariants((all) =>
      all.filter((v) => v.slot === undefined || next.some((s) => s.slot === v.slot)),
    )
  }
  // The footer notes Save is described by, as they show: the two lines, then the blocking reason.
  const footerNoteIds =
    [
      keptLine !== null ? keptFixedLineId : null,
      opensSeries ? staysPrivateLineId : null,
      blockedReason !== null ? blockedReasonId : null,
    ]
      .filter((id) => id !== null)
      .join(' ') || undefined

  function handleFreqChange(value: string): void {
    const nextFreq = value as SeriesFreq | 'none'
    setFreq(nextFreq)
    // Tracking follows Repeat until the switch is flipped; once flipped (or seeded) it keeps
    // its state, so a Repeat round trip never silently untracks a habit being edited.
    if (!trackedTouched) setTracked(nextFreq !== 'none')
    if (nextFreq === 'weekly') {
      setWeekdays([anchor.getDay()])
    } else if (nextFreq === 'monthly') {
      setMonthlyMode('day')
    }
  }

  function handleMonthlyModeChange(value: string): void {
    const nextMode = value as 'day' | 'nth'
    setMonthlyMode(nextMode)
    if (nextMode === 'nth') {
      setNthOrdinal(computeDefaultOrdinal(anchor))
      setNthWeekday(anchor.getDay())
    }
  }

  function toggleWeekday(day: number): void {
    setWeekdays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b),
    )
  }

  // Always emit a FULLY-FORMED rule for the selected freq (every rule-mode field
  // for that freq present, others absent) — updateSeries clears non-supplied
  // rule fields only on a freq CHANGE, so a partial payload would silently keep
  // stale fields on a same-freq edit (series wave issue #2).
  function buildRecurrence(): EventFormRecurrence | undefined {
    if (freq === 'none') return undefined
    const until = untilDate !== undefined ? toLocalDateString(untilDate) : undefined
    const untilField = until !== undefined ? { until } : {}

    if (freq === 'weekly') {
      return { freq, weekdays: [...weekdays].sort((a, b) => a - b), ...untilField }
    }
    if (freq === 'monthly') {
      if (monthlyMode === 'nth') {
        return {
          freq,
          nthOrdinal: nthOrdinal as number,
          nthWeekday: nthWeekday as number,
          ...untilField,
        }
      }
      return { freq, dayOfMonth: anchor.getDate(), ...untilField }
    }
    if (freq === 'yearly') {
      return {
        freq,
        month: anchor.getMonth() + MONTH_OFFSET,
        dayOfMonth: anchor.getDate(),
        ...untilField,
      }
    }
    return { freq, ...untilField }
  }

  /** What Save sends for the date's `time`, with `saved` the list. */
  function valuesOf(
    time: NonNullable<typeof built>,
    saved: readonly DetailBlock[],
  ): EventFormValues {
    const recurrence = showRecurrence ? buildRecurrence() : undefined
    const tracking = showTracking
      ? { tracked: isTracked, weeklyTarget: isHabit ? (weeklyTarget ?? null) : null }
      : {}

    const { slot } = time
    // Fields that read an end equal to the start can't tell no time from whole
    // days, so an untouched row goes out with the instants it is stored with.
    const { startAt, endAt } = keptTime !== null && endIsStart ? keptTime : time

    return {
      title,
      startAt,
      endAt,
      ...(slot !== null ? { wallClockSlot: slot } : {}),
      allDay,
      fixed,
      color: color === DEFAULT_COLOR ? null : color,
      visibility,
      ...(keepPrivateShown && keepPrivate ? { keepPrivate: true } : {}),
      location: location.trim() || null,
      description: description.trim() || null,
      locationVisible,
      descriptionVisible,
      ...(recurrence !== undefined ? { recurrence } : {}),
      ...(recurrence !== undefined && !isEdit ? { seriesId: newSeriesId } : {}),
      ...(repeatOnShown && repeatOn.length > 0 ? { repeatOn } : {}),
      ...tracking,
      ...(usesGearShown && usesGear !== seededUsesGear ? { usesGear } : {}),
      ...(variantsChanged ? { dayVariants: savedVariants } : {}),
      ...(slotsChanged ? { slots: ruleSlots } : {}),
      ...(showReminder ? { remindMinutesBefore } : {}),
      ...(isEdit && sameDetails(saved, storedDetails) ? {} : { details: saved }),
    }
  }

  const listening = onFieldsChange !== undefined
  const reportFields = React.useEffectEvent((): void => {
    if (built !== null) onFieldsChange?.(valuesOf(built, details))
  })
  React.useEffect(() => {
    if (listening) reportFields()
  }, [listening, draftKey])

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>): void => {
    e.preventDefault()

    // A date is required in both modes — all-day events map to real 00:00–23:59
    // instants of the picked local day so the library can place them.
    if (built === null) return

    // Blank checklist items (a template seeds empty ones) are dropped, not errors.
    const savedDetails = dropBlankChecklistItems(details)
    const problem = findDetailsProblem(savedDetails)
    if (problem !== null) {
      errorCountRef.current += 1
      setDetailsError({ ...problem, id: errorCountRef.current })
      return
    }

    onSubmit(valuesOf(built, savedDetails))
  }

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      onSubmit={handleSubmit}
      title={dialogTitle}
      description={
        isEdit
          ? `Edit ${editedThing} details.`
          : dialogTitle === 'New habit'
            ? 'A repeating event with a weekly target.'
            : 'Create an event.'
      }
      // A disabled Save names its reason via aria-describedby.
      // One row (the library footer is flex-col-reverse with no gap, so bare
      // buttons touched on phones): the reason first, then the buttons, 12px
      // apart; on phones Save stacks over Cancel 8px apart, and from sm up the
      // reason takes the left and centres on the buttons' 40px line.
      // A series edit adds the kept-fixed line (#285) and, while its fields share
      // more than the series does, what stays private, above the reason. Their
      // status regions are always mounted, empty until there is a line, so
      // while the notes column is empty it takes back the 12px the stacked
      // phone footer's gap would still give it.
      footer={({ formId: sheetFormId, close }) => (
        <div className="flex w-full flex-col gap-3 sm:flex-row sm:items-center">
          {(isSeriesEdit || blockedReason !== null) && (
            <div
              className={cn(
                'flex flex-col gap-1 sm:mr-auto',
                footerNoteIds === undefined && 'max-sm:-mb-3',
              )}
            >
              {isSeriesEdit && (
                <div className="text-muted-foreground text-sm">
                  <p id={keptFixedLineId} role="status" data-testid="kept-fixed-line">
                    {keptLine !== null && <span>{keptLine}</span>}
                  </p>
                  <p id={staysPrivateLineId} role="status" data-testid="stays-private-line">
                    {opensSeries && <span>{STAYS_PRIVATE_LINE}</span>}
                  </p>
                </div>
              )}
              {blockedReason !== null && (
                <p id={blockedReasonId} className="text-muted-foreground text-sm">
                  {blockedReason}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-col-reverse gap-2 sm:ml-auto sm:flex-row">
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              form={sheetFormId}
              disabled={blockedReason !== null || isPending}
              aria-describedby={footerNoteIds}
            >
              {isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}
    >
      {/* Field rhythm (design system forms): 16px between fields, 6px label to
          control, 12px inside a tight set, sections split by a rule. */}
      <div className="flex flex-col gap-4">
        {seriesLink !== undefined && <SeriesPopoverRow link={seriesLink} />}
        {/* Title */}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={titleId}>Title</Label>
          <Input
            id={titleId}
            aria-label="Title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Event title"
            maxLength={MAX_TITLE_LENGTH}
          />
        </div>

        {/* Fixed and All day both govern the time below: one tight set. */}
        <div data-testid="time-switches" className="flex flex-col gap-3">
          {/* Fixed (cybond-specs#9) — while on, the time below is read-only. */}
          <div className="flex flex-col">
            <div className="flex items-center gap-2">
              {/* aria-labelledby: a <label for> does not name a switch <button> in the
              browser's axe button-name check. */}
              <Switch
                id={fixedId}
                checked={fixed}
                onCheckedChange={handleFixedChange}
                aria-labelledby={`${fixedId}-label`}
                aria-describedby={fixedSwitchDescribedBy}
              />
              {/* The calendar chip's lock glyph, closed while Fixed is on. Decoration
              only: the label text stays the switch's whole accessible name. */}
              <Label
                id={`${fixedId}-label`}
                htmlFor={fixedId}
                className="inline-flex items-center gap-1.5"
              >
                {fixed ? (
                  <Lock className="size-4" aria-hidden="true" />
                ) : (
                  <LockOpen className="text-muted-foreground size-4" aria-hidden="true" />
                )}
                {FIXED_SWITCH_LABEL}
              </Label>
            </div>
            {/* Always mounted (empty, no height, while Fixed is off) so it is a live
            region before any text arrives: the span mounts each time Fixed turns on,
            so its text — "Time restored" after a revert — is announced once. */}
            <p
              id={fixedHintId}
              role="status"
              data-testid="fixed-hint"
              className={cn('text-muted-foreground text-xs', fixed && 'mt-1.5')}
            >
              {fixed && <span>{timeRestored ? FIXED_RESTORED_HINT : FIXED_HINT}</span>}
            </p>
            {/* Series edit only, always mounted like the hint above: says what the
            pending Fixed change does to the events already on the calendar. */}
            {isSeriesEdit && (
              <p
                id={seriesFixedHintId}
                role="status"
                data-testid="fixed-series-hint"
                className={cn('text-muted-foreground text-xs', seriesFixedChanged && 'mt-1.5')}
              >
                {seriesFixedChanged && (
                  <span>{fixed ? SERIES_FIXED_HINT : SERIES_UNFIXED_HINT}</span>
                )}
              </p>
            )}
            {/* An imported row only, always mounted like the hints above: its own
            paragraph, shown while Fixed is off, so switching Fixed off announces it. */}
            {isImportedEdit && (
              <p
                id={importNoteId}
                role="status"
                data-testid="google-import-note"
                className={cn('text-muted-foreground text-xs', importNoteShown && 'mt-1.5')}
              >
                {importNoteShown && <span>{importNote}</span>}
              </p>
            )}
          </div>

          {/* All-day — aria-disabled (still focusable, never native disabled) while Fixed. */}
          <div className="flex items-center gap-2">
            <Switch
              id={`${formId}-all-day`}
              checked={allDay}
              onCheckedChange={fixed ? undefined : setAllDay}
              aria-labelledby={`${formId}-all-day-label`}
              aria-disabled={fixed || undefined}
              aria-describedby={fixed ? fixedHintId : undefined}
            />
            <Label id={`${formId}-all-day-label`} htmlFor={`${formId}-all-day`}>
              All day
            </Label>
          </div>
        </div>

        {fixed ? (
          // A row not stored fixed still sends the time it shows, so its error shows here too (#625).
          <div className="flex flex-col gap-1.5">
            <FixedTimeFields
              date={taskDate}
              startTime={startTime}
              onStartTimeChange={handleStartTimeChange}
              endTime={endTime}
              onEndTimeChange={handleEndTimeChange}
              allDay={allDay}
              use24h={use24h}
              describedBy={timeDescribedBy}
            />
            {nextDayHint}
            {timeError !== null && (
              <p id={timeErrorId} className="text-destructive-text text-sm">
                {timeError}
              </p>
            )}
          </div>
        ) : allDay ? (
          <LabelledDatePicker
            id={dateFieldId}
            label="Date"
            placeholder="Pick a date"
            value={taskDate}
            onValueChange={setTaskDate}
          />
        ) : (
          // The date field stays outside the keyed time fields.
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={dateFieldId}>Date</Label>
              <DatePicker
                id={dateFieldId}
                value={taskDate}
                onValueChange={setTaskDate}
                placeholder="Pick a date"
              />
            </div>
            {/* The error hugs the times it explains (6px, the label-to-control step). */}
            <div className="flex flex-col gap-1.5">
              <TaskTimeFields
                key={timeFieldsKey}
                date={taskDate}
                onDateChange={setTaskDate}
                startTime={startTime}
                onStartTimeChange={handleStartTimeChange}
                endTime={endTime}
                onEndTimeChange={handleEndTimeChange}
                showDate={false}
                use24h={use24h}
                aria-invalid={timeError !== null || undefined}
                aria-describedby={timeDescribedBy}
                invalidField={timeError === null || timeOrderInvalid ? 'end' : undefined}
              />
              {nextDayHint}
              {timeError !== null && (
                <p id={timeErrorId} className="text-destructive-text text-sm">
                  {timeError}
                </p>
              )}
            </div>
          </div>
        )}

        {/* Repeat — composes with all-day (all-day series emit real day-boundary instants).
          The rule is part of the time, so it is read-only while Fixed is on (natively
          disabled like the time fields, described by the same hint; focus is on the
          Fixed switch when that happens). */}
        {showRecurrence && (
          <div className="border-border flex flex-col gap-4 border-t pt-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={repeatId}>Repeat</Label>
              <Select value={freq} onValueChange={handleFreqChange} disabled={fixed}>
                <SelectTrigger
                  id={repeatId}
                  aria-label="Repeat"
                  aria-describedby={fixed ? fixedHintId : undefined}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Does not repeat</SelectItem>
                  <SelectItem value="daily">Daily</SelectItem>
                  <SelectItem value="weekly">Weekly</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                  <SelectItem value="yearly">Yearly</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {repeatOnShown && (
              <RepeatOnDays
                ownDay={anchor.getDay()}
                value={repeatOn}
                onChange={setRepeatOn}
                errorId={repeatOnError !== null ? timeErrorId : undefined}
              />
            )}

            {freq === 'weekly' && (
              // 32px pills with a 40px hit area: gap-2 lets the overhangs meet.
              <div className="flex gap-2" role="group" aria-label="Repeat days">
                {WEEKDAYS.map((day) => (
                  <button
                    key={day}
                    type="button"
                    aria-label={DAY_FULL[day]}
                    aria-pressed={weekdays.includes(day)}
                    disabled={fixed}
                    onClick={() => toggleWeekday(day)}
                    className={cn(
                      'focus-visible:ring-ring h-8 w-8 rounded-full text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
                      HIT_AREA_CLASS,
                      weekdays.includes(day)
                        ? 'bg-primary text-primary-foreground'
                        : 'border-input bg-background text-muted-foreground hover:text-foreground border',
                    )}
                  >
                    {DAY_ABBR[day]}
                  </button>
                ))}
              </div>
            )}

            {freq === 'monthly' && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={monthlyModeId}>Monthly mode</Label>
                <Select
                  value={monthlyMode}
                  onValueChange={handleMonthlyModeChange}
                  disabled={fixed}
                >
                  <SelectTrigger id={monthlyModeId} aria-label="Monthly mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="day">{`On day ${anchor.getDate()}`}</SelectItem>
                    <SelectItem value="nth">On the Nth weekday</SelectItem>
                  </SelectContent>
                </Select>

                {monthlyMode === 'nth' && (
                  <div className="flex gap-2">
                    <Select
                      value={String(nthOrdinal)}
                      onValueChange={(v) => setNthOrdinal(Number(v))}
                      disabled={fixed}
                    >
                      <SelectTrigger aria-label="Ordinal" className="w-32">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ORDINAL_OPTIONS.map((o) => (
                          <SelectItem key={o.value} value={String(o.value)}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select
                      value={String(nthWeekday)}
                      onValueChange={(v) => setNthWeekday(Number(v))}
                      disabled={fixed}
                    >
                      <SelectTrigger aria-label="Weekday" className="w-32">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WEEKDAYS.map((day) => (
                          <SelectItem key={day} value={String(day)}>
                            {DAY_FULL[day]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}

            {freq === 'yearly' && (
              <p className="text-muted-foreground text-sm">
                {`Repeats every year on ${MONTH_NAMES[anchor.getMonth()]} ${anchor.getDate()}`}
              </p>
            )}

            {freq !== 'none' && (
              <LabelledDatePicker
                id={untilId}
                label="Ends on"
                placeholder="No end date"
                value={untilDate}
                onValueChange={setUntilDate}
                disabled={fixed}
              />
            )}
          </div>
        )}

        {perDayShown && (
          <PerDayFields
            timeFieldsKey={timeFieldsKey}
            variants={ruleVariants}
            ruleDays={ruleDays}
            onChange={handleDayVariantsChange}
            slots={ruleSlots}
            baseTitle={title}
            baseStartMinutes={baseTimes.startMinutes}
            baseDurationMin={baseTimes.durationMin}
            showTime={!allDay}
            timeDisabled={fixed}
            timeDescribedBy={fixed ? fixedHintId : undefined}
            use24h={use24h}
          />
        )}

        {timesShown && (
          <SeriesTimesFields
            timeFieldsKey={timeFieldsKey}
            slots={slots}
            onChange={handleSlotsChange}
            takenNumbers={seededSlots.map(({ slot }) => slot)}
            ruleDays={ruleDays}
            imported={isSeriesEdit && imported}
            baseTitle={title}
            baseStartMinutes={baseTimes.startMinutes}
            baseDurationMin={baseTimes.durationMin}
            timeDisabled={fixed}
            timeDescribedBy={fixed ? fixedHintId : undefined}
            use24h={use24h}
          />
        )}

        {/* Tracking (#798) — a tracked series is a habit, with a weekly target. */}
        {showTracking && (
          <div className="border-border flex flex-col gap-4 border-t pt-4">
            <div className="flex items-center gap-2">
              <Switch
                id={trackedId}
                checked={tracked}
                onCheckedChange={handleTrackedChange}
                aria-labelledby={`${trackedId}-label`}
              />
              <Label id={`${trackedId}-label`} htmlFor={trackedId}>
                {repeats ? 'Track as a habit' : 'Track this event'}
              </Label>
            </div>
            {isHabit && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={targetId}>Weekly target</Label>
                <NumberInput
                  id={targetId}
                  aria-label="Weekly target"
                  allowEmpty
                  value={weeklyTarget}
                  onChange={handleTargetChange}
                  min={MIN_WEEKLY_TARGET}
                  max={MAX_WEEKLY_TARGET}
                />
              </div>
            )}
          </div>
        )}

        {/* Uses gear (#758) — a repeating series only; gives it a section in My gear. */}
        {usesGearShown && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Switch
                id={usesGearId}
                checked={usesGear}
                onCheckedChange={setUsesGear}
                aria-labelledby={`${usesGearId}-label`}
                aria-describedby={`${usesGearId}-hint`}
              />
              <Label id={`${usesGearId}-label`} htmlFor={usesGearId}>
                Uses gear
              </Label>
            </div>
            <p id={`${usesGearId}-hint`} className="text-muted-foreground text-xs">
              Gives it its own section in My gear, on Me.
            </p>
          </div>
        )}

        {/* Remind me (cybond-specs#5) — tracked events and exercise sessions only. */}
        {showReminder && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={remindId}>Remind me</Label>
            <Select
              value={remindMinutesBefore === null ? REMIND_OFF : String(remindMinutesBefore)}
              onValueChange={(v) => setRemindMinutesBefore(parseRemindValue(v))}
            >
              <SelectTrigger id={remindId} aria-label="Remind me">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={REMIND_OFF}>Off</SelectItem>
                {REMIND_MINUTES_OPTIONS.map((minutes) => (
                  <SelectItem key={minutes} value={String(minutes)}>
                    {remindLabel(minutes)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Color — the visible caption names the picker's own swatch group. */}
        <div className="flex flex-col gap-1.5">
          <span id={colorLabelId} className="text-sm leading-none font-medium">
            Color
          </span>
          <ColorSwatchPicker value={color} onChange={setColor} aria-labelledby={colorLabelId} />
        </div>

        {/* Visibility — who can see this event/series on a profile view. */}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={visibilityId}>Visibility</Label>
          <div className="flex items-center gap-2">
            <Select value={visibility} onValueChange={(v) => setVisibility(v as Visibility)}>
              <SelectTrigger id={visibilityId} aria-label="Visibility" className="flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="public">Public</SelectItem>
                <SelectItem value="friends">Friends</SelectItem>
                <SelectItem value="busy">Busy (time only)</SelectItem>
                <SelectItem value="private">Private</SelectItem>
              </SelectContent>
            </Select>
            {keepPrivateShown && (
              <Button
                type="button"
                variant={keepPrivate ? 'default' : 'outline'}
                size="sm"
                aria-pressed={keepPrivate}
                aria-describedby={keepPrivateHintId}
                className={cn('shrink-0', HIT_AREA_44_CLASS)}
                onClick={() => setKeepPrivate((pressed) => !pressed)}
              >
                {keepPrivate && <Check aria-hidden="true" className="size-4" />}
                Keep private
              </Button>
            )}
          </div>
          {keepPrivateShown && (
            <p id={keepPrivateHintId} className="text-muted-foreground text-xs">
              Keep private holds this session private when the series changes.
            </p>
          )}
          {sharingDisabledHintId !== null && (
            <p id={sharingDisabledHintId} className="text-muted-foreground text-xs">
              {SHARING_DISABLED_HINT}
            </p>
          )}
        </div>

        {/* Location */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${formId}-location`}>Location</Label>
            <SharedToggle
              subject="location"
              shared={locationVisible}
              onSharedChange={setLocationVisible}
              disabledHintId={sharingDisabledHintId}
            />
          </div>
          <Input
            id={`${formId}-location`}
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="Location (optional)"
          />
        </div>

        {/* Description */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${formId}-description`}>Description</Label>
            <SharedToggle
              subject="description"
              shared={descriptionVisible}
              onSharedChange={setDescriptionVisible}
              disabledHintId={sharingDisabledHintId}
            />
          </div>
          <Textarea
            id={`${formId}-description`}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Description (optional)"
            className="min-h-16"
          />
        </div>

        <DetailsEditor
          blocks={details}
          onChange={handleDetailsChange}
          error={detailsError}
          sharedSeed={shareDetailsByDefault}
          sharingHintId={sharingDisabledHintId}
          myTemplates={myTemplates}
          onApplyTemplate={applyTemplate}
        />

        {mode === 'edit' && onSaveAsTemplate !== undefined && (
          <SaveAsTemplate onSave={onSaveAsTemplate} defaultName={initialValues?.title ?? ''} />
        )}
      </div>
      {discardQuestion}
    </FormSheet>
  )
}

EventFormDialog.displayName = 'EventFormDialog'
