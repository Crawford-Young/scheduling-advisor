'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { CalendarPlus, Lock, Plus } from 'lucide-react'
import {
  Button,
  toast,
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  MonthCalendarView,
  type CalendarEvent as LibraryCalendarEvent,
  type CreateRequest,
  type DayWindow,
  type EventCreateSubmitPayload,
} from '@/lib/ui'
import {
  EventFormDialog,
  TIME_GAP_ERROR,
  type EventFormValues,
} from '@/components/forms/event-form-dialog'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { ClientWeekCalendar } from '@/components/calendar/client-week-calendar'
import { CalendarNavigator, type CalendarNav } from '@/components/calendar/calendar-navigator'
import { CalendarViewSkeleton } from '@/components/calendar/week-calendar-skeleton'
import {
  GridSeed,
  useDrawnRows,
  afterShortForm,
  useHeldReseed,
  useReseedAfterPress,
} from '@/components/calendar/drawn-rows'
import { useFixedConfirm } from '@/components/calendar/fixed-confirm'
import { scopeSharing } from '@/components/calendar/scope-sharing'
import { useSeriesScope, type ScopeWeekday } from '@/components/calendar/series-scope'
import { FollowCalendar, useCalendarReturn } from '@/components/calendar/use-calendar-return'
import { useEditedPlansConfirm } from '@/components/calendar/edited-plans-confirm'
import { editedPlansOf } from '@/lib/edited-plans'
import { ownDaysOf } from '@/components/calendar/own-days'
import { focusFell } from '@/components/events/focus-fell'
import { SelectionToolbar } from '@/components/calendar/selection-toolbar'
import { guardShiftOnChips } from '@/components/calendar/shift-chip-guard'
import { useIsClient } from '@/hooks/use-is-client'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { useReturnFocus } from '@/lib/use-return-focus'
import type { AsleepRowsByWidth } from '@/lib/calendar-asleep-rows'
import {
  anchorFromGridStart,
  gridStart,
  pickedCell,
  VIEW_DAYS,
  type CalendarView,
} from '@/lib/calendar-view'
import { keptPrivate } from '@/lib/changed-sharing'
import { changedText } from '@/lib/changed-text'
import { cn } from '@/lib/utils'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  editTimeFields,
  localMinuteOfDay,
  newHabitDefaults,
  nextFullHourRange,
  rebaseTime,
  toRepeatOnCreateInputs,
  toSeriesSubmitInput,
  type EventCreateInput,
  type TypedTime,
} from '@/components/forms/event-form-submit'
import {
  createEventOnce,
  noticeNotCreated,
  openCreateForm,
  sendTry,
  type CreateForm,
  type CreateKind,
} from '@/components/forms/create-once'
import {
  saveMovesOnCurrentTime,
  saveOnCurrentTime,
  type DraggedMove,
  saveOnSeenTime,
  timeRefusalOf,
  type CurrentTimeSave,
  type TimeRefusal,
} from '@/components/forms/save-on-current-time'
import { updateEvent, deleteEvent } from '@/server/actions/events'
import { createEvents } from '@/server/actions/chat-mutations'
import { dropKeepingClock, type MovedTime } from '@/lib/calendar-shift'
import { moveEvents, updateSeriesDay, updateSeriesOccurrences } from '@/server/actions/event-bulk'
import { createDaySeries, createSeries } from '@/server/actions/series'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { deriveDaySeries } from '@/lib/day-series'
import { inlineCreateTimes } from '@/lib/inline-create-times'
import {
  changedFields,
  seriesScopeEdit,
  seriesScopeTime,
  type EditSeed,
  type SeriesScopeEdit,
} from '@/lib/series-scope-edit'
import { importNoteApplies } from '@/lib/google-import'
import {
  NOT_ON_SERIES_DAY,
  SERIES_DAY_CROSSING_ERROR,
  SERIES_DAY_FREQ_ERROR,
  SERIES_DAYS_ERROR,
  SERIES_EDIT_FAILED,
  SERIES_FIXED_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
} from '@/lib/schemas/event-bulk'
import { FIXED_EVENT_ERROR, SERIES_FIXED } from '@/lib/fixed-refusals'
import { EVENT_GONE, NOT_FOUND, isFixedSessionInTheWay, movesGoneText } from '@/lib/refusals'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import type { DetailView } from '@/lib/detail-views'
import type { MenuTemplate, SaveTemplateResult } from '@/lib/event-templates'
import { officialTemplate, type OfficialTemplate } from '@/lib/official-templates'
import { browserTimeZone } from '@/lib/profile-hour-window'
import { weekdayName, type SeriesPatternLink } from '@/lib/series-pattern-words'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import {
  landedElsewhereText,
  NOTHING_MOVED,
  timeRefusalText,
  type DroppedTime,
  type EventTime,
} from '@/lib/time-changed'
import { clockTime } from '@/lib/time-of-day'
import { localDayKeys, localWeekday, zonedWallClock } from '@/lib/series-generation'
import { EventDetailsView } from '@/components/calendar/event-details-view'
import { SeriesPopoverRow } from '@/components/calendar/series-popover-row'

const SAVED_NOTE = 'Event saved.'

/** "All in series" refusals toasted as they are, instead of the generic failure. */
const SERIES_REFUSALS: readonly string[] = [
  SERIES_FIXED_ERROR,
  SERIES_DAYS_ERROR,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
  SERIES_EDIT_FAILED,
]

/** "Every <Weekday>" refusals toasted as they are, instead of the generic failure. */
const SERIES_DAY_REFUSALS: readonly string[] = [
  SERIES_DAY_FREQ_ERROR,
  SERIES_DAY_CROSSING_ERROR,
  NOT_ON_SERIES_DAY,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
  SERIES_FIXED,
  FIXED_EVENT_ERROR,
  SERIES_EDIT_FAILED,
]

/** The fill fields a weekday's own write holds (`updateSeriesDaySchema`). */
const DAY_FILL_FIELDS: ReadonlySet<string> = new Set(['title', 'description'])

/** Whether two instants fall on the same date on the wall clock of `zone`. */
function sameLocalDay(zone: string, a: string, b: string): boolean {
  return localDayKeys(zone, [Date.parse(a), Date.parse(b)]).size === 1
}

/**
 * Whether "Every <Weekday>" can hold a new time: a timed row moved within its
 * own date in the series' zone. Core refuses another date
 * (`SERIES_DAY_CROSSING_ERROR`) and keeps a weekday's rows timed, so neither
 * is offered.
 */
function dayTimeFits(zone: string, start: string, rowStart: string, rowAllDay: boolean): boolean {
  return !rowAllDay && sameLocalDay(zone, start, rowStart)
}

/** The weekday an instant falls on, on the wall clock of `zone`. */
function weekdayIn(zone: string, instant: string): number {
  const { year, month, day } = zonedWallClock(zone, new Date(instant))
  return localWeekday(year, month, day)
}

/**
 * Whether "Every <Weekday>", asked about the `asked` weekday, still holds a time
 * worked out again over the one stored now (`current`): an event moved to
 * another weekday since would rewrite that weekday's sessions, not the ones the
 * person chose. An edit with no time of its own asks only for that weekday. One
 * with no time left is the server's to answer.
 */
function weekdayStillFits(
  zone: string,
  asked: number,
  current: EventTime,
  time: TypedTime,
): boolean {
  if (current.startAt === null) return true
  if (weekdayIn(zone, current.startAt) !== asked) return false
  return !time.startAt || dayTimeFits(zone, time.startAt, current.startAt, current.allDay)
}

/**
 * Whether "Every <Weekday>" can hold the whole edit: a title, a description
 * and a timed start and end on the same day as `row`, the stored row the form
 * opened over. Anything more (colour, details,
 * all-day, ...) leaves the choice out rather than dropping part of the edit.
 */
function fitsOneWeekday(edit: SeriesScopeEdit, row: AppCalendarEvent, zone: string): boolean {
  const timeFits =
    edit.startAt === undefined ||
    (edit.allDay !== true && dayTimeFits(zone, edit.startAt, row.start, row.allDay === true))
  return timeFits && Object.keys(edit.fields).every((key) => DAY_FILL_FIELDS.has(key))
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface AppCalendarEvent {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly end: string
  readonly color?: string | null
  readonly allDay?: boolean
  readonly location?: string | null
  readonly description?: string | null
  readonly status: 'pending' | 'completed'
  /**
   * Fixed (`events.fixed`, cybond-specs#9). Maps onto the library's `locked`,
   * which blocks drag/resize client-side; the chip's lock toggle flips it via
   * updateEvent, and updateEvent refuses a time change on a fixed row.
   */
  readonly fixed?: boolean
  /** Who can see this event when it surfaces on someone else's profile view. */
  readonly visibility: Visibility
  /** Per-detail sharing (cybond-specs#8); seeds the edit dialog's Shared toggles. */
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  /** Persisted detail blocks (validated server-side); seeds the edit dialog. */
  readonly details?: readonly DetailBlock[]
  /** Habit occurrence (`events.tracked`); with an exercise block, offers Remind me. */
  readonly tracked?: boolean
  /** Reminder lead time (cybond-specs#5); seeds the edit dialog's Remind me select. */
  readonly remindMinutesBefore?: RemindMinutesBefore | null
  /**
   * The series this occurrence belongs to (null/absent: a one-off). A change to
   * one asks "This event / All in series" (cybond-specs#26 part 2).
   */
  readonly seriesId?: string | null
  /** Which of its series' times of the day it stands for (`events.series_slot`); absent is 0. */
  readonly seriesSlot?: number
  /**
   * A Google change would rewrite this event while it is not fixed (#444); the
   * edit dialog then says so. The only fact of the import the client gets.
   */
  readonly imported: boolean
  /**
   * The sync writes this event through its own active Google link (an override
   * or RDATE occurrence), not by rebuilding its series: the dialog then keeps
   * the one-off note. Optional; absent reads as false.
   */
  readonly importLinked?: boolean
  /**
   * A moved session still at the import's default level with none chosen for
   * it (the page decides it, owner only): the edit dialog offers "Keep private".
   */
  readonly offerKeepPrivate?: boolean
  /**
   * The Google calendar's colour of an imported event the person has not
   * coloured themselves (`#rrggbb`, #674 C; the page decides it, owner only).
   * The library paints it over `color` and picks black or white text.
   */
  readonly colorHex?: string | null
}

/** The finished edit's "Keep private"; a move or resize has none. */
type KeepChoice = Pick<EventFormValues, 'keepPrivate'>

/**
 * A changed time and the one it was typed or dragged over. `values` is empty
 * when the edit leaves the time alone, or when the write's own fields hold it: a
 * drag on "All in series" names no allDay, so each session keeps its own.
 */
type TimedEdit = Pick<CurrentTimeSave<object>, 'values' | 'opening'>

/** What "All in series" takes beside its fields. */
interface AllSeriesEdit extends KeepChoice {
  /** Absent: the edit leaves the time alone. */
  readonly timed?: TimedEdit
}

/** What "Every <Weekday>" takes beside its fields; it always names the time it saw. */
interface SeriesDayEdit extends KeepChoice {
  readonly timed: TimedEdit & Required<Pick<CurrentTimeSave<object>, 'fits'>>
  /** Where a drag dropped the chip; a form's save has none. */
  readonly dropped?: DroppedTime
}

/**
 * Opens the edit form again over what was typed. `recorded`: "Keep private" is
 * in already. `refused`: the save was refused for a time changed elsewhere.
 */
type KeepDraft = (recorded?: boolean, refused?: TimeRefusal) => void

/** The stored row's time, as the server names one. */
function timeOf(row: Pick<AppCalendarEvent, 'start' | 'end' | 'allDay'>): EventTime {
  return { startAt: row.start, endAt: row.end, allDay: row.allDay ?? false }
}

/** The row a form opened over, now measured from the time stored since. */
function withTime(row: AppCalendarEvent, time: EventTime): AppCalendarEvent {
  return {
    ...row,
    start: time.startAt ?? row.start,
    end: time.endAt ?? row.end,
    allDay: time.allDay,
  }
}

// "Keep private" with a series scope: the level is the session's own, so it
// goes on the session first. A refusal there writes nothing to the series.
async function keptFirst<T>(
  values: KeepChoice,
  eventId: string,
  save: () => Promise<T>,
): Promise<T | Awaited<ReturnType<typeof updateEvent>>> {
  if (values.keepPrivate === true) {
    const recorded = await updateEvent({ id: eventId, ...keptPrivate(values) })
    if ('error' in recorded) return recorded
  }
  return save()
}

// ─── Mapping (app → library) ──────────────────────────────────────────────────
// Prefer the event's persisted color. A falsy persisted color maps to the
// library's literal 'default' variant (its chip does `ev.color ?? 'default'`) —
// the same fallback the create-form emits when no swatch is chosen.

function toLibraryEvent(e: AppCalendarEvent, subtitle?: string): LibraryCalendarEvent {
  const color = e.color ? (e.color as LibraryCalendarEvent['color']) : 'default'
  return {
    id: e.id,
    title: e.title,
    start: e.start,
    end: e.end,
    color,
    allDay: e.allDay ?? undefined,
    location: e.location ?? undefined,
    description: e.description ?? undefined,
    // Completion contract: the chip renders a one-click complete circle (opt-in
    // via `completable`); `completed` drives the filled state and toggling it
    // fires onEventToggleComplete.
    completed: e.status === 'completed',
    completable: true,
    // Fixed → the library's `locked`: drives the chip's lock affordance, and
    // the library gates move/resize/delete on locked rows client-side. This is
    // the only place the app WRITES `locked`; the delete, move and toolbar
    // paths read it back, since the library confirms on its own copy.
    locked: e.fixed ?? undefined,
    // Only when set: an imported event in its Google calendar's colour.
    ...(e.colorHex ? { colorHex: e.colorHex } : {}),
    // Only for a session with a plan. The library draws it under the title and
    // time where the chip has a whole line free, and always in its popover.
    ...(subtitle === undefined ? {} : { subtitle }),
  }
}

// Seeds the app-owned EventFormDialog from the library event the popover's Edit
// action delivered (start/end are already real UTC instants). What is NOT part of
// the library's CalendarEvent contract comes from the stored row as the dialog
// opened over it (`opening`), and Fixed, the level, the Shared switches and
// `details` from the `seed` recorded with it, never the live row's (#945); the
// dialog sends `details` only when the list changed, so an untouched save
// writes none.
function toEventFormValues(
  e: LibraryCalendarEvent,
  opening: AppCalendarEvent | undefined,
  seed: EditSeed,
): EventFormValues {
  return {
    title: e.title,
    startAt: e.start,
    endAt: e.end,
    allDay: e.allDay ?? false,
    color: e.color ?? null,
    location: e.location ?? null,
    description: e.description ?? null,
    ...seed,
    tracked: opening?.tracked,
    remindMinutesBefore: opening?.remindMinutesBefore,
  }
}

/**
 * `opening`, the event as the library's popover opened its form over it, with
 * what the form handed over, which is how the grid draws the event from then on.
 * A time left alone there stays the opening's own: the popover re-builds it to
 * the minute. The popover puts an end clock before the start's on the next day:
 * when only the start was typed, the end moves along and the length stays.
 */
function handedOver(
  e: LibraryCalendarEvent,
  opening: AppCalendarEvent,
  seed: EditSeed,
): AppCalendarEvent {
  const { startAt } = editTimeFields(toEventFormValues(e, opening, seed), false, opening)
  const typed = {
    startAt: e.start,
    endAt: endFollowsStart(e, opening) ? movedEnd(e.start, opening) : e.end,
    allDay: e.allDay ?? false,
  }
  return {
    ...(startAt === undefined ? opening : withTime(opening, typed)),
    title: e.title,
    color: e.color,
    location: e.location,
    description: e.description,
  }
}

/** Whether only the start clock was typed, to `opening`'s end or later on its one day. */
function endFollowsStart(e: LibraryCalendarEvent, opening: AppCalendarEvent): boolean {
  const clock = (instant: string): number => localMinuteOfDay(new Date(instant))
  const day = (instant: string): string => new Date(instant).toDateString()
  if (day(opening.start) !== day(opening.end)) return false
  const start = clock(e.start)
  const end = clock(opening.end)
  return clock(opening.start) < end && clock(e.end) === end && start >= end
}

function movedEnd(start: string, opening: AppCalendarEvent): string {
  const length = Date.parse(opening.end) - Date.parse(opening.start)
  return new Date(Date.parse(start) + length).toISOString()
}

/** Whether a drop leaves the event at the times its chip showed. */
function isAt(row: Pick<AppCalendarEvent, 'start' | 'end'>, to: MovedTime): boolean {
  return (
    Date.parse(row.start) === Date.parse(to.startAt) && Date.parse(row.end) === Date.parse(to.endAt)
  )
}

function sameTime(a: AppCalendarEvent, b: AppCalendarEvent): boolean {
  return a.start === b.start && a.end === b.end && (a.allDay ?? false) === (b.allDay ?? false)
}

/** Whether both read the same start and end clock, whatever their day. */
function sameClocks(a: AppCalendarEvent, b: AppCalendarEvent): boolean {
  const minute = (instant: string): number => localMinuteOfDay(new Date(instant))
  return minute(a.start) === minute(b.start) && minute(a.end) === minute(b.end)
}

interface TypedOverRow {
  readonly row: AppCalendarEvent
  /** The typed time would end before it starts over the row's: the row's own stays. */
  readonly timeRefused: boolean
}

/**
 * What was typed in the library's popover (`typed` over `opened`, see `handedOver`)
 * put over the event as it is `now`: a refresh can bring it back changed while the
 * popover's form still holds what it opened with. Only the two clocks are typed
 * there: the day and All day it hands over are the event's as drawn now.
 */
function typedOver(
  typed: AppCalendarEvent,
  opened: AppCalendarEvent,
  now: AppCalendarEvent,
): TypedOverRow {
  const row = { ...now, ...changedText(typed, opened) }
  const untyped = sameClocks(typed, opened) && (typed.allDay ?? false) === (now.allDay ?? false)
  if (untyped) return { row, timeRefused: false }
  const { start, end, allDay = false } = typed
  const time = { startAt: start, endAt: end, allDay }
  const rebased = sameTime(opened, now) ? time : rebaseTime(time, timeOf(opened), timeOf(now))
  if (rebased === null) return { row, timeRefused: true }
  return { row: withTime(row, { ...time, ...rebased }), timeRefused: false }
}

/**
 * The library's popover hands its Edit over with what was typed there, which is
 * stored nowhere yet. True when that differs from the event as it was `shown`.
 */
function popoverEdited(typed: AppCalendarEvent, shown: AppCalendarEvent): boolean {
  const drawn = (row: AppCalendarEvent): string => {
    const { title, start, end, allDay, color, location, description } = toLibraryEvent(row)
    return JSON.stringify([
      [title, start, end, allDay ?? false, color],
      [location || null, description || null],
    ])
  }
  return drawn(typed) !== drawn(shown)
}

// ─── CalendarClient ───────────────────────────────────────────────────────────

interface CalendarClientProps {
  /** The validated `?view=`; absent means this width's last view here, else its default. */
  readonly view?: CalendarView
  /**
   * The validated `?date=` (or a legacy `?week=`) as `YYYY-MM-DD`; absent
   * means today, which the browser decides (the server's zone is not the viewer's).
   */
  readonly date?: string
  readonly events: readonly AppCalendarEvent[]
  readonly wakeHour: number
  readonly sleepHour: number
  /** Per-day awake windows in fractional hours, Sun-first (7 entries). */
  readonly dayWindows: readonly DayWindow[]
  /** The "N while asleep" rows the skeleton holds a place for (`asleepRowsByWidth`, built server-side). */
  readonly asleepRows?: AsleepRowsByWidth
  /** Render event times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h: boolean
  /** Account default (`calendarPrefs.defaultVisibility`) — seeds the "New event" dialog's Visibility select. */
  readonly defaultVisibility: Visibility
  /**
   * Account default (`calendarPrefs.shareDetailsByDefault`) — seeds the "New
   * event" dialog's Shared toggles and the Shared flag of blocks added in any
   * dialog here.
   */
  readonly shareDetailsByDefault?: boolean
  /** Google Calendar is connected, or was and needs a reconnect: the empty cue suggests no connect. */
  readonly calendarConnected?: boolean
  /**
   * Event id → one line of the session plan's exercises, for events with their
   * own plan (built server-side). It is the chip's subtitle, which the library's
   * popover shows too, and an entry adds the popover's "Open session" link.
   */
  readonly sessionSummaries?: Readonly<Record<string, string>>
  /**
   * Event id → read-only views of the event's note, checklist and link blocks
   * (built server-side, field by field). Feeds the chip popover's details.
   */
  readonly detailViews?: Readonly<Record<string, readonly DetailView[]>>
  /**
   * Series id → the series' pattern in words, its link and what it shares
   * (`buildSeriesLinks`, built server-side from the person's own series,
   * cybond-specs#46). Feeds the "Repeats · …" line of an occurrence's popover
   * and edit dialog, and the question an edit of one asks.
   */
  readonly seriesInfo?: Readonly<Record<string, SeriesPatternLink>>
  /**
   * The official template `?template=` names (Use on /templates/browse), checked by
   * the page: the new-event form opens filled in from it, once.
   */
  readonly newEventTemplateKey?: string
  /**
   * The event `?event=` names (Move on a session page), checked by the page to be
   * one of `events` and not fixed: its edit form opens, once.
   */
  readonly openEventId?: string
  /** The person's own templates (cybond-specs#31), offered in both event dialogs. */
  readonly myTemplates?: readonly MenuTemplate[]
  /**
   * The `saveEventAsTemplate` server action, handed down by the page (never
   * imported here). Bound to the edited event's id; omitted, the edit dialog
   * offers no "Save as template".
   */
  readonly saveEventAsTemplate?: (input: unknown) => Promise<SaveTemplateResult>
}

/** Who may see an event, and its location and description. */
interface EventSharing {
  readonly visibility: Visibility
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
}

/** What a copy shares when its source is unknown: private, both switches off. */
const SHARES_NOTHING: EventSharing = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
}

/**
 * One Duplicate popover: what reopens it, the sharing its copy asks for, and
 * the source's id, so the server caps the copy at the source's sharing now.
 */
interface Duplicate {
  readonly request: CreateRequest
  readonly sharing: EventSharing
  readonly sourceId: string
}

interface DropDuplicateOnMoveProps {
  readonly place: string
  readonly drop: (none: null) => void
}

/**
 * Drops the open Duplicate when the grid's view or date (`place`) changes: a
 * remounted popover closes without reporting it, and its sharing must not
 * reach a later create. The navigator moves without re-rendering this page, so
 * the change is watched from inside its children.
 */
function DropDuplicateOnMove({ place, drop }: DropDuplicateOnMoveProps): null {
  React.useEffect(() => () => drop(null), [place, drop])
  return null
}

const NO_SESSION_SUMMARIES: Readonly<Record<string, string>> = {}
const NO_DETAIL_VIEWS: Readonly<Record<string, readonly DetailView[]>> = {}
const NO_SERIES_INFO: Readonly<Record<string, SeriesPatternLink>> = {}
// Month is read-only: a controlled, always-empty selection turns its
// Ctrl/Cmd+click and long-press toggle into a no-op.
const NO_SELECTION: readonly string[] = []
// Month fills its wrapper (cybond-specs#25). `MonthCalendarView` (0.45) takes
// a className on its region only, so the rest reaches its DOM by structure,
// like the picked-day rules in globals.css: the region grows, its
// `[role=grid]` becomes a growing column, and the week rows (every row after
// the weekday header) grow from a zero basis, so they share the height
// equally and never drop under the cells' own `min-h-28`.
const MONTH_FILL_CLASS = cn(
  'grow',
  '[&>[role=grid]]:flex [&>[role=grid]]:grow [&>[role=grid]]:flex-col',
  '[&>[role=grid]>[role=row]:not(:first-child)]:grow',
  '[&>[role=grid]>[role=row]:not(:first-child)]:basis-0',
)

/** The Add menu trigger's name, and its tooltip while the word is not shown. */
const ADD_LABEL = 'Add'

const EDIT_FAILED = 'Could not save event — calendar restored'
const MOVE_FAILED = 'Could not reschedule — calendar restored'

// Why a drag moved nothing. A chip with no stored row yet (`opening`) was never
// there to be deleted.
function moveFailureText(error: unknown, moves: readonly DraggedMove[]): string {
  if (error !== NOT_FOUND || moves.some(({ opening }) => opening === undefined)) return MOVE_FAILED
  return movesGoneText(moves.length)
}
/** "Keep private" was recorded, the series write it came with was not. */
const KEPT_ONLY = "Kept this session private, but your other changes weren't saved"

/** What a refused series write says: `refusals` as they are, null for any other. */
function namedRefusal(error: unknown, refusals: readonly string[]): string | null {
  if (error === NOT_FOUND) return EVENT_GONE
  return typeof error === 'string' && refusals.includes(error) ? error : null
}

/**
 * The toast for a series write refused with `reason` (null: none worth naming),
 * after `kept` says whether "Keep private" was already recorded with the session.
 */
function seriesRefusalText(kept: boolean, reason: string | null, failure: string): string {
  if (!kept) return reason ?? failure
  return reason === null ? KEPT_ONLY : `${KEPT_ONLY}. ${reason}`
}

/**
 * Collects the items one task hands over and flushes them together in a
 * microtask. The library fires one callback per event in a single task (a
 * Shift drag-create across days, a group drag of a selection), so each such
 * gesture becomes ONE server call. `flush` is the one from the render that
 * queued the first item.
 */
function useMicrotaskBatch<T>(flush: (items: readonly T[]) => void): (item: T) => void {
  const queueRef = React.useRef<T[]>([])
  return (item) => {
    const queue = queueRef.current
    queue.push(item)
    if (queue.length > 1) return
    queueMicrotask(() => {
      queueRef.current = []
      flush(queue)
    })
  }
}

/**
 * The popover's "Fixed" line (cybond-specs#9): the chip's lock glyph plus the
 * word, sitting in the library's own detail list rhythm (icon + `text-xs`,
 * 8px under the line above). The library's action row keeps the toggle.
 * resyncToken interaction: it reads the LIBRARY event's `locked`, which the
 * chip toggle and dialog save refresh through refreshAndResync(), so the line
 * follows the chip with no extra bump.
 */
function FixedPopoverRow(): React.JSX.Element {
  return (
    <div
      data-testid="popover-fixed"
      className="text-muted-foreground flex items-center gap-2 px-3 pb-2"
    >
      <Lock className="size-3.5 shrink-0" aria-hidden="true" />
      <p className="text-xs">Fixed · can&apos;t be moved</p>
    </div>
  )
}

// resyncToken interaction: none for these rows. They read the
// `sessionSummaries` / `detailViews` PROPS keyed by event id, and the series
// line the `seriesInfo` PROP through the persisted `events`, not the library's
// internal `localEvents`, so every router.refresh() delivers fresh links, blocks
// and words without a token bump. An optimistically created event has none until
// the refresh lands. The plan's line is not here: it is the event's `subtitle`,
// which the library's popover draws from `localEvents`, so it needs a bump: see
// `drawn` in CalendarClient.
function SessionPopoverBlock({ eventId }: { readonly eventId: string }): React.JSX.Element {
  return (
    <div className="border-border border-t px-3 py-2">
      <Link
        href={`/sessions/${eventId}`}
        className="text-foreground text-xs font-medium underline underline-offset-4"
      >
        Open session
      </Link>
    </div>
  )
}

/** The new-event form's values for an official template, from today's next full hour. */
function officialTemplateValues(
  { title, durationMinutes, allDay, color, build }: OfficialTemplate,
  shared: boolean,
): Partial<EventFormValues> {
  const range = nextFullHourRange()
  const values = { title, allDay, color, details: build(shared) }
  if (allDay) return { ...range, ...values }
  // Wall-clock minutes, as `nextFullHourRange` counts its hour.
  const end = new Date(range.startAt)
  end.setMinutes(end.getMinutes() + durationMinutes)
  return { ...range, ...values, endAt: end.toISOString() }
}

/** Drops `?<name>=<value>` from the address, keeping the rest; false when it isn't there. */
function takeParam(name: 'template' | 'event', value: string): boolean {
  const params = new URLSearchParams(window.location.search)
  if (params.get(name) !== value) return false
  params.delete(name)
  const { pathname, hash } = window.location
  const search = params.size === 0 ? '' : `?${params.toString()}`
  window.history.replaceState(null, '', `${pathname}${search}${hash}`)
  return true
}

/** Runs `next` once the page's own transition ends, or now: until then it paints over the form. */
function afterPageTransition(next: () => void): void {
  // TypeScript's DOM types don't have it yet, nor does every browser.
  const { activeViewTransition: running } = document as {
    readonly activeViewTransition?: { readonly finished: Promise<unknown> } | null
  }
  if (running === undefined || running === null) next()
  else running.finished.then(next, next)
}

/** Focuses the visible Add button (two mount on a phone; the hidden one takes no focus). */
function focusAddButton(): void {
  const buttons = document.querySelectorAll<HTMLElement>('[data-calendar-add]')
  for (const button of buttons) button.focus()
}

export function CalendarClient({
  view,
  date,
  events: storedEvents,
  wakeHour,
  sleepHour,
  dayWindows,
  asleepRows,
  use24h,
  defaultVisibility,
  shareDetailsByDefault = false,
  calendarConnected = false,
  sessionSummaries = NO_SESSION_SUMMARIES,
  detailViews = NO_DETAIL_VIEWS,
  seriesInfo = NO_SERIES_INFO,
  newEventTemplateKey,
  openEventId,
  myTemplates,
  saveEventAsTemplate,
}: CalendarClientProps): React.JSX.Element {
  // `events` are the rows as shown: an all-day one on its own days in this zone.
  // A save names the stored time behind the shown one (`ownDays`).
  const ownDays = React.useMemo(() => ownDaysOf(storedEvents), [storedEvents])
  const events = ownDays.rows
  const [showFullDay, setShowFullDay] = useState(false)
  const hourStart = showFullDay ? 0 : wakeHour
  const hourCount = showFullDay ? 24 : sleepHour - wakeHour
  const sleepEnabled = showFullDay
  const sleepStart = sleepHour
  const sleepEnd = wakeHour
  // The delete-confirm dialog and the event-edit dialog are app-owned; the
  // drag-create popover lives in the library. null = no dialog open.
  const [deleteTarget, setDeleteTarget] = useState<LibraryCalendarEvent | null>(null)
  const [editTarget, setEditTarget] = useState<LibraryCalendarEvent | null>(null)
  // The stored row's Fixed, level, Shared switches and detail blocks as the edit
  // dialog opened with them: a save sends only the ones the person changed, so a stale
  // `fixed: false` never lifts updateEvent's fixed guard on an event fixed since
  // then (#945), and sharing saved elsewhere since then stands.
  const [editSeed, setEditSeed] = useState<EditSeed>(() => openingSeed(undefined))
  // The row as its chip showed it when the edit dialog opened (`drawnRows`): a
  // save measures every field and the time against it, so one saved elsewhere
  // since then stands. It can differ from what the dialog shows only by what the
  // popover's own Save changed. undefined = no stored row then (a chip still
  // saving).
  const [editStored, setEditStored] = useState<AppCalendarEvent | undefined>(undefined)
  // What a save from an older build left unsaved (#49): the edit dialog opens
  // again over it, so the typed edit is not lost. null = seed from the event.
  const [editDraft, setEditDraft] = useState<EventFormValues | null>(null)
  // The edit dialog opened on something typed that is stored nowhere: that
  // draft, or what the popover changed before it (`popoverEdited`).
  const [editOpenedUnsaved, setEditOpenedUnsaved] = useState(false)
  // Header Add menu ("Event" / "Habit"): non-null opens EventFormDialog in
  // create mode with these seeds — next full hour + 1h; "Habit" adds tracking
  // on and a weekly rule on that day.
  const [newEventDefaults, setNewEventDefaults] = useState<Partial<EventFormValues> | null>(null)
  // Those seeds are a draft kept from an older build's save (#49).
  const [newEventKept, setNewEventKept] = useState(false)
  // Controlled create-popover reopen (0.25.0): a non-null `request` re-opens the
  // library's create popover at `slot`, seeded from `draft` — the "duplicate
  // from event" flow. The library opens on the non-null transition; a
  // dismiss-without-submit fires onCreateRequestDismiss, submit flows through
  // onEventCreate.
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null)
  // resyncToken re-seeds WeekCalendarView from the events prop WITHOUT
  // remounting: the library applies move/resize/edit/delete optimistically and
  // never re-derives from props on its own, so router.refresh() alone cannot
  // restore the view. Bumping the token forces a re-seed while preserving
  // in-calendar week navigation. confirmedRef keeps a confirmed delete's
  // onOpenChange(false) close from firing a second immediate bump.
  // A re-seed a refresh brings waits for an open short form (`useHeldReseed`).
  // Every bump waits for the release of a press on the grid (`useReseedAfterPress`).
  const [resyncToken, setResyncToken] = useState(0)
  const reseedGrid = React.useCallback(() => setResyncToken((t) => t + 1), [])
  const afterPress = useReseedAfterPress(reseedGrid)
  const bumpResyncToken = afterPress.reseed
  const heldReseed = useHeldReseed(bumpResyncToken)
  const { ask: askReseed } = heldReseed
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // Tracks the router.refresh transition so the token bump waits until the
  // fresh events prop has arrived — bumping synchronously would re-seed from
  // the STALE props.
  const [isRefreshing, startRefreshTransition] = useTransition()
  const refreshQueuedRef = React.useRef(false)
  const confirmedRef = React.useRef(false)
  // The edit dialog's twin of confirmedRef: a save vs a close without saving.
  const editSavedRef = React.useRef(false)
  const drawnRows = useDrawnRows()
  // Whether an edit or new-event form is open now, for a save that settles
  // later: the drafts it kept wait for that form, and for a short form on the
  // grid (`afterShortForm`), and open one at a time, oldest first.
  const formOpenRef = React.useRef(false)
  const waitingDrafts = React.useRef<(() => void)[]>([])
  const stopDraftWait = React.useRef<(() => void) | undefined>(undefined)
  React.useEffect(() => () => stopDraftWait.current?.(), [])
  const openNextDraft = React.useCallback((): void => {
    stopDraftWait.current?.()
    if (waitingDrafts.current.length === 0) return
    stopDraftWait.current = afterShortForm(() => {
      if (formOpenRef.current) return
      formOpenRef.current = true
      waitingDrafts.current.shift()!()
    })
  }, [])
  function openDraft(open: () => void): void {
    waitingDrafts.current.push(open)
    openNextDraft()
  }
  const isClient = useIsClient()
  // "This is a fixed event. Move anyway?" (cybond-specs#19): the library asks
  // it before a drag, resize, popover edit or delete touches a fixed event.
  const calendarReturn = useCalendarReturn()
  const { restore: restoreCalendarFocus } = calendarReturn
  const fixed = useFixedConfirm(restoreCalendarFocus)
  // An all-day chip opens the edit dialog from code, with no Radix Trigger to
  // hand focus back to (WCAG 2.4.3, #258): the chip is remembered as it is
  // pressed and refocused once the dialog has closed, saved or not.
  const { remember: rememberEditOpener, restore: restoreEditOpener } = useReturnFocus()
  // A form a Move link opened has no such element: focus goes to the Add button,
  // as for a form a template link opened.
  const editOpenedByLink = React.useRef(false)
  React.useEffect(() => {
    if (editTarget !== null) return
    if (editOpenedByLink.current) focusAddButton()
    else restoreEditOpener()
    // The quick form's own Edit is gone by now: back to the event it was on.
    restoreCalendarFocus()
    editOpenedByLink.current = false
  }, [editTarget, restoreEditOpener, restoreCalendarFocus])
  // "This event / All in series" (cybond-specs#26 part 2): asked when a single
  // move/resize or an edit Save changes one occurrence of a series.
  const seriesScope = useSeriesScope(restoreCalendarFocus)
  const editedPlans = useEditedPlansConfirm(use24h)
  // Memoized on the persisted rows and their plan lines, which arrive together:
  // MonthCalendarView re-seeds whenever this array's identity changes, so it
  // changes only when a refresh delivers rows.
  const libraryEvents = React.useMemo(
    () => events.map((e) => toLibraryEvent(e, sessionSummaries[e.id])),
    [events, sessionSummaries],
  )
  const eventStarts = React.useMemo(() => events.map((e) => e.start), [events])
  // Event id → its series' words and link (cybond-specs#46); a one-off, an
  // optimistic chip or a series the page has no words for has none.
  const seriesLinkByEvent = React.useMemo(() => {
    const byEvent = new Map<string, SeriesPatternLink>()
    for (const e of events) {
      const link = e.seriesId == null ? undefined : seriesInfo[e.seriesId]
      if (link !== undefined) byEvent.set(e.id, link)
    }
    return byEvent
  }, [events, seriesInfo])

  // A refresh this component did not start (`ViewerTimeZoneSync`'s) can bring
  // events changed elsewhere, and the column views draw from the library's own
  // copy: rows that would draw differently re-seed the grid, never a remount.
  // The library holds a bump back while a drag is under way. No bump is added
  // while a save or a refresh of our own is under way, or while a dialog holds
  // a change the library has drawn and nothing has stored: each of those ends
  // in its own bump, and one here would drop the drawn change early. It runs
  // before the effect below, which clears `refreshQueuedRef`. Sorted, since the
  // order of the rows says nothing about what is drawn.
  const drawn = React.useMemo(
    () => JSON.stringify([...libraryEvents].sort((a, b) => a.id.localeCompare(b.id))),
    [libraryEvents],
  )
  const seenDrawnRef = React.useRef(drawn)
  const holdsUnsaved = editTarget !== null || deleteTarget !== null || seriesScope.asking
  React.useEffect(() => {
    if (seenDrawnRef.current === drawn) return
    seenDrawnRef.current = drawn
    if (!isPending && !holdsUnsaved && !refreshQueuedRef.current) askReseed()
  }, [drawn, isPending, holdsUnsaved, askReseed])

  // When the refresh transition settles, bump the token so WeekCalendarView
  // re-seeds from the freshly-arrived events prop.
  React.useEffect(() => {
    if (!isRefreshing && refreshQueuedRef.current) {
      refreshQueuedRef.current = false
      askReseed()
    }
  }, [isRefreshing, askReseed])

  // Every server-mutating path (success OR error) ends here: refresh, then bump
  // the token once the new events prop has arrived. A refresh without a
  // connection would leave the page, so it waits for the server to answer.
  function refreshNow(): void {
    refreshQueuedRef.current = true
    startRefreshTransition(() => {
      router.refresh()
    })
  }
  const refreshWhenReachable = useRefreshWhenReachable(refreshNow)
  function refreshAndResync(): void {
    if (navigator.onLine) refreshNow()
    else refreshWhenReachable()
  }

  // Immediate token bump, no refresh round-trip — delete cancel, the library's
  // undo of a delete, edit-dialog cancel and a dropped recurrence edit, where only
  // the library's own optimistic change needs reverting. The props are the last
  // rows read: while a save is still on its way they are older, and its own
  // refresh brings the grid up to date.
  function resyncNow(): void {
    bumpResyncToken()
  }

  // Every save runs here: `settle` reads the result, then refreshAndResync().
  // A tab on an older build shows the shared update notice instead and only
  // re-seeds the grid (resyncNow()), since a refresh from that tab would fail;
  // `keepDraft` then opens the dialog the save came from again over what was
  // typed, since nothing was stored. A save with no answer keeps the draft too,
  // and the grid catches up once the server answers.
  function persist<T>(
    save: () => Promise<T>,
    settle: (result: T) => void,
    keepDraft?: () => void,
  ): void {
    // The last "saved" is not about this save.
    calendarReturn.announce('')
    startTransition(async () => {
      const result = await save().catch(noticeUnconfirmed)
      if (result === NOTICED || result === UNCONFIRMED) {
        resyncNow()
        keepDraft?.()
        if (result === UNCONFIRMED) refreshWhenReachable()
        return
      }
      settle(result)
      refreshAndResync()
    })
  }

  // A create form's save. One that made nothing keeps the draft, and says why.
  function persistCreate<T extends object>(
    form: CreateForm,
    kind: CreateKind,
    save: () => Promise<T>,
    failure: string,
    keepDraft: () => void,
  ): void {
    persist(
      () => sendTry(form, kind, save),
      (result) => {
        if (!('error' in result)) {
          calendarReturn.announce(SAVED_NOTE)
          return
        }
        noticeNotCreated(result, form, failure, use24h)
        keepDraft()
      },
      keepDraft,
    )
  }

  // One-off creates: several in ONE createEvents call, a single one via createEvent.
  function createOneOffs(
    form: CreateForm,
    inputs: readonly Partial<EventCreateInput>[],
    keepDraft: () => void,
  ): void {
    if (inputs.length > 1) {
      const failure = 'Could not create events — calendar restored'
      const { duplicateOf } = form
      const sent = inputs.map((input) => ({ ...input, duplicateOf }))
      persistCreate(form, 'events', () => createEvents({ events: sent }), failure, keepDraft)
      return
    }
    const failure = 'Could not create event — calendar restored'
    persistCreate(form, 'event', () => createEventOnce(form, inputs[0]!), failure, keepDraft)
  }

  // What the edit dialog opens with. Sharing the row does not hold (a chip still
  // saving has no row here yet) is this page's copy of the account's defaults.
  function openingSeed(persisted: AppCalendarEvent | undefined): EditSeed {
    return {
      fixed: persisted?.fixed ?? false,
      visibility: persisted?.visibility ?? defaultVisibility,
      locationVisible: persisted?.locationVisible ?? shareDetailsByDefault,
      descriptionVisible: persisted?.descriptionVisible ?? shareDetailsByDefault,
      details: persisted?.details ?? [],
    }
  }

  // The library popover's Edit action fires onEventEdit; the app opens its own
  // EventFormDialog seeded from the event. An event carrying `recurrenceDays`
  // is the library's Shift-press "recurrence select" (cybond-specs#26), which
  // the app does not offer (`guardShiftOnChips` makes the press plain): it is
  // dropped. resyncToken interaction: the library has already drawn phantom
  // copies from its own optimistic edit, so resyncNow() re-seeds them away.
  function handleEventEdit(libEvent: LibraryCalendarEvent): void {
    if (libEvent.recurrenceDays !== undefined) {
      resyncNow()
      return
    }
    editSavedRef.current = false
    // A re-seed held for this form: the sheet's close re-seeds, and the rows,
    // not the grid's older copy, are what the event is now.
    if (heldReseed.take()) drawnRows.seeded(events)
    const stored = events.find((e) => e.id === libEvent.id)
    const seed = openingSeed(stored)
    setEditSeed(seed)
    setEditDraft(null)
    // Never `stored` as it is: a drag or an earlier popover Save shows on the
    // chip before its row is refreshed, and a refreshed row can wait for the grid.
    const opening = stored && drawnRows.shown(stored)
    setEditStored(opening)
    if (opening === undefined) {
      setEditOpenedUnsaved(false)
      setEditTarget(libEvent)
      return
    }
    // What was typed is told from what the popover's form opened with, and shown
    // over the row as it is now: that form is never filled in again.
    const opened = drawnRows.openedWith(opening)
    const typed = handedOver(libEvent, opened, seed)
    drawnRows.drew(typed)
    const { row, timeRefused } = typedOver(typed, opened, opening)
    if (timeRefused) toast.error(timeRefusalText(timeOf(opening), 'ends-before-start', use24h))
    setEditOpenedUnsaved(popoverEdited(row, opening))
    setEditTarget({ ...toLibraryEvent(row), locked: libEvent.locked })
  }

  // An all-day chip has no popover: since ui 0.56.0 it is a button calling
  // onEventClick, and a click opens the edit dialog on the stored event. A
  // fixed one asks "Edit anyway?" first, as the library does before a popover's
  // Edit. Timed chips call onEventClick too but open their own popover, so they
  // are left alone. resyncToken interaction: none; the dialog's close resyncs.
  // The chip is remembered for the dialog's close; a declined fixed one is
  // restored at once, as the question itself does, so no later close reuses it.
  function handleAllDayClick(
    _piece: LibraryCalendarEvent,
    { source }: { readonly source: LibraryCalendarEvent },
  ): void {
    if (source.allDay !== true) return
    rememberEditOpener()
    if (source.locked !== true) {
      handleEventEdit(source)
      return
    }
    void fixed.confirm({ action: 'edit', events: [source] }).then((ok) => {
      if (ok) handleEventEdit(source)
      else restoreEditOpener()
    })
  }

  // Says so when a save was refused because the time was changed elsewhere since
  // the form opened and the edit does not go with it: nothing was written but a
  // `kept` "Keep private", and the form opens again over the time stored now.
  function refusedForTime(result: object, kept: boolean, keepDraft?: KeepDraft): boolean {
    const refused = timeRefusalOf(result)
    if (refused === null) return false
    const reason = timeRefusalText(refused.refusedTime, refused.reason, use24h)
    toast.error(seriesRefusalText(kept, reason, reason))
    keepDraft?.(kept, refused)
    return true
  }

  // Says so when a saved drag put a chip somewhere other than the drop.
  function sayIfLandedElsewhere(
    dropped: readonly DroppedTime[],
    written: readonly EventTime[],
  ): void {
    const text = landedElsewhereText(dropped, written, use24h)
    if (text !== null) toast.info(text)
  }

  // The zone core shifts the event's series in; without a link, this browser's.
  function seriesZoneOf(id: string): string {
    return seriesLinkByEvent.get(id)?.timeZone ?? browserTimeZone()
  }

  // "All in series" (cybond-specs#26 part 2): the edited occurrence and its
  // series' upcoming ones in ONE updateSeriesOccurrences call. Like every
  // server-mutating path it ends in refreshAndResync(), success or error.
  // Four refusals say what happened instead of the generic failure: another
  // occurrence is fixed, a monthly or yearly series would change day, the
  // occurrences changed but the series did not, or the write failed whole
  // (`SERIES_EDIT_FAILED`: nothing changed, save again). `seriesId` is the
  // series the question was asked about: when the Undo of a merge has put the
  // event back in another since, that same refusal says to save again. A form's
  // changed time is in `edit.timed`, not `input`. Core shifts every session by
  // the change from the time stored now, so a time changed elsewhere refuses the
  // save (`saveOnSeenTime`).
  function saveAllInSeries(
    seriesId: string,
    input: Readonly<Record<string, unknown>> & { readonly eventId: string },
    edit: AllSeriesEdit,
    failure: string,
    keepDraft?: KeepDraft,
  ): void {
    // Set once the series write is reached: the record, if any, is in by then.
    let kept = false
    persist(
      () =>
        keptFirst(edit, input.eventId, () => {
          kept = edit.keepPrivate === true
          if (edit.timed === undefined) return updateSeriesOccurrences(input, seriesId)
          return saveOnSeenTime({
            ...edit.timed,
            send: ownDays.savingInSeries(
              input.eventId,
              seriesZoneOf(input.eventId),
              (typed, timeSeen) =>
                updateSeriesOccurrences(
                  { ...input, ...seriesScopeTime(typed), timeSeen },
                  seriesId,
                ),
            ),
          })
        }),
      (result) => {
        if (refusedForTime(result, kept, keepDraft)) return
        if ('error' in result) {
          const reason = namedRefusal(result.error, SERIES_REFUSALS)
          toast.error(seriesRefusalText(kept, reason, failure))
        }
      },
      keepDraft,
    )
  }

  // "Every <Weekday>" (cybond-specs#46): the edited occurrence and its series'
  // upcoming ones on that weekday in ONE updateSeriesDay call, which also
  // writes the weekday's own title or time. Ends in refreshAndResync() too. One
  // that would remove sessions with an edited plan writes nothing and names
  // them (#1152): a yes sends it again with their ids, a no opens the form it
  // came from over what was typed. "Keep private" is recorded before the call
  // that asks, so a no says it stands and reopens the form without the offer,
  // and a second call (with ids) starts out kept. Every call names the time the
  // edit saw (`edit.timed`, no `values` when it leaves the time alone), so an
  // event moved to another weekday since is refused, never that weekday changed.
  function saveSeriesDay(
    input: Readonly<Record<string, unknown>> & { readonly eventId: string },
    edit: SeriesDayEdit,
    failure: string,
    keepDraft?: KeepDraft,
    replaceEditedPlans?: readonly string[],
  ): void {
    let kept = replaceEditedPlans !== undefined && edit.keepPrivate === true
    const sent = replaceEditedPlans ? { ...input, replaceEditedPlans } : input
    let written: TypedTime = {}
    persist(
      () =>
        keptFirst(edit, input.eventId, () => {
          kept = edit.keepPrivate === true
          return saveOnCurrentTime({
            ...edit.timed,
            send: ownDays.saving(input.eventId, (typed, timeSeen) => {
              written = typed
              // No allDay: the weekday's write keeps the timed row timed.
              const { startAt, endAt, wallClockSlot } = seriesScopeTime(typed) ?? {}
              const time = startAt === undefined ? {} : { startAt, endAt, wallClockSlot }
              return updateSeriesDay({ ...sent, ...time, timeSeen })
            }),
          })
        }),
      (result) => {
        if (refusedForTime(result, kept, keepDraft)) return
        if (!('error' in result)) {
          const { startAt, endAt } = written
          // A drag sends both ends, and moves no all-day row this way.
          if (edit.dropped)
            sayIfLandedElsewhere(
              [edit.dropped],
              [{ startAt: startAt!, endAt: endAt!, allDay: false }],
            )
          return
        }
        const { error } = result
        const sessions = editedPlansOf(result)
        if (sessions === null) {
          const reason = isFixedSessionInTheWay(error)
            ? error
            : namedRefusal(error, SERIES_DAY_REFUSALS)
          toast.error(seriesRefusalText(kept, reason, failure))
          return
        }
        void editedPlans.confirm(sessions).then((ok) => {
          const ids = sessions.map(({ id }) => id)
          if (ok) {
            saveSeriesDay(input, edit, failure, keepDraft, ids)
            return
          }
          if (kept) toast.error(KEPT_ONLY)
          keepDraft?.(kept)
        })
      },
      keepDraft,
    )
  }

  // The weekday the stored start behind a shown time falls on in `zone`.
  function storedWeekday(zone: string, id: string, shown: EventTime): number {
    return weekdayIn(zone, ownDays.stored(id, shown).startAt!)
  }

  // The weekday and time "Every <Weekday>, <time>" names (it adds the choice to
  // the question), else undefined: offered only when the series has per-day
  // variants or several times a day ("All in series" then moves them all), the
  // edit `fits` the series' zone, and the series runs the edited row's own time
  // (`seriesSlot`) on its weekday, read in that zone from the stored time, as
  // core reads it (`storedWeekday`).
  function scopeWeekday(
    row: AppCalendarEvent,
    fits: (zone: string) => boolean,
  ): ScopeWeekday | undefined {
    const link = seriesLinkByEvent.get(row.id)
    if (link === undefined || !fits(link.timeZone)) return undefined
    if (!link.hasVariants && link.times.every(({ slot }) => slot === BASE_SLOT)) return undefined
    const day = storedWeekday(link.timeZone, row.id, timeOf(row))
    const time = link.times.find(
      ({ weekday, slot }) => weekday === day && slot === (row.seriesSlot ?? BASE_SLOT),
    )
    return time && { name: weekdayName(day), time: clockTime(time.startMinutes, use24h) }
  }

  // Persists the finished edit. A save that changes a series occurrence asks
  // "This event / All in series" first; an unchanged one (or a one-off) saves
  // as before. resyncToken interaction: while the question is open the grid
  // keeps the library's optimistic copy, also when a background refresh brings
  // changed rows (`holdsUnsaved` above); Cancel re-seeds it at once
  // (resyncNow(), nothing was stored) and opens the edit again as typed
  // (`keepDraft` below), and both scopes bump only after their
  // pending call settles (refreshAndResync()). editSavedRef is already set, so
  // the edit dialog's close never adds a bump of its own. A time typed in a
  // spring-forward gap (#616) is only the series' to store, as its rule's slot:
  // "This event" would store instants up to an hour off, so it is refused like
  // a one-off's gap time (#615), and the edit opens again as after a Cancel.
  // A save from an older build (#49) opens the dialog again over the edit as
  // typed (`keepDraft`): what the dialog left out (untouched details) it seeds
  // from what it first opened with, which also stays the dialog's baseline
  // (`editBaseline`), never the draft. Every field and the time are measured
  // against that opening (`editStored`, `editSeed`), so what was saved elsewhere
  // since then stands; the live row only says which series to ask about. "Every
  // <Weekday>" is the opening's too: the weekday named is the one `timeSeen` is on.
  function handleEditSubmit(target: LibraryCalendarEvent, values: EventFormValues): void {
    editSavedRef.current = true
    setEditTarget(null)
    const seed = editSeed
    const persisted = events.find((e) => e.id === target.id)
    // A chip that was still saving as the dialog opened is measured against its
    // row now that there is one.
    const opening = editStored ?? persisted
    // A level already `recorded` is offered no more: `false` says so to the dialog.
    const reopen: KeepDraft = (recorded, refused) => {
      editSavedRef.current = false
      // The save's close already handed focus back to the opener and forgot it:
      // remember it again, so closing the kept draft returns there too.
      rememberEditOpener()
      // Its own opening again, whatever dialog has opened since: what the person
      // changed is still a change on the next try.
      setEditSeed(seed)
      // After a `refused` time the form shows the one stored now, and the next
      // try is measured from it.
      setEditStored(refused && opening ? withTime(opening, refused.refusedTime) : opening)
      setEditDraft({
        ...values,
        ...(refused && { wallClockSlot: undefined, ...refused.shownTime }),
        ...(recorded ? { keepPrivate: false } : {}),
      })
      setEditOpenedUnsaved(true)
      setEditTarget(target)
    }
    const keepDraft: KeepDraft = (...answer) => openDraft(() => reopen(...answer))
    const seriesId = persisted?.seriesId ?? null
    const seriesEdit =
      opening === undefined || seriesId === null ? null : seriesScopeEdit(values, opening, seed)
    if (
      persisted === undefined ||
      opening === undefined ||
      seriesId === null ||
      seriesEdit === null
    ) {
      saveEdit(target, values, seed, opening, keepDraft)
      return
    }
    const { fields, ...typedTime } = seriesEdit
    const weekday = scopeWeekday(opening, (zone) => fitsOneWeekday(seriesEdit, opening, zone))
    const { keepPrivate } = values
    const retimed = typedTime.startAt !== undefined
    const seen = timeOf(opening)
    // The library asked "Edit anyway?" before opening a locked event.
    const allowFixed = target.locked === true ? { allowFixed: true } : {}
    const own = {
      visibility: persisted.visibility,
      locationVisible: persisted.locationVisible ?? false,
      descriptionVisible: persisted.descriptionVisible ?? false,
      details: persisted.details ?? [],
    }
    const sharing = scopeSharing({
      eventId: target.id,
      seriesId,
      // Without a link, the row's own is the nearest there is.
      series: seriesLinkByEvent.get(target.id)?.sharing ?? own,
      event: new Date(persisted.start) > new Date() ? own : null,
      fields,
    })
    // The question a refused save may ask hands focus back here.
    editedPlans.remember()
    void seriesScope
      .ask({ title: target.title, action: 'edit', weekday, sharing })
      .then((scope) => {
        if (scope === null) {
          resyncNow()
          keepDraft()
        } else if (scope === 'one' && typedTime.wallClockSlot !== undefined) {
          toast.error(TIME_GAP_ERROR)
          resyncNow()
          keepDraft()
        } else if (scope === 'one') saveEdit(target, values, seed, opening, keepDraft)
        else if (scope === 'day') {
          // Offered only for an occurrence with a link (`scopeWeekday`).
          const zone = seriesLinkByEvent.get(target.id)!.timeZone
          const asked = storedWeekday(zone, target.id, seen)
          saveSeriesDay(
            { eventId: target.id, ...fields, ...allowFixed },
            {
              keepPrivate,
              timed: {
                values: retimed ? values : {},
                opening: seen,
                fits: (current, time) =>
                  weekdayStillFits(zone, asked, ownDays.stored(target.id, current), time),
              },
            },
            EDIT_FAILED,
            keepDraft,
          )
        } else {
          saveAllInSeries(
            seriesId,
            {
              eventId: target.id,
              ...(Object.keys(fields).length > 0 ? { fields } : {}),
              ...(scope === 'allShared' ? { upcomingSharing: 'share' } : {}),
              ...allowFixed,
            },
            { keepPrivate, ...(retimed ? { timed: { values, opening: seen } } : {}) },
            EDIT_FAILED,
            keepDraft,
          )
        }
      })
  }

  // The single-event save: one updateEvent call with only what the person
  // changed (`changedFields`). `opening` and `seed` are the stored row as the
  // dialog opened over it, not the library's optimistic event, which the
  // popover's inline edit may already have changed (#139), nor the row as it
  // stands now (#945). No time goes while the event stays fixed as the dialog
  // showed it (its time read-only), nor while it reads as stored; a changed one
  // goes over the time stored now (`saveOnCurrentTime`). Turning Fixed off and
  // moving the event saves both in this ONE call, so updateEvent's fixed guard
  // accepts the time change.
  function saveEdit(
    target: LibraryCalendarEvent,
    values: EventFormValues,
    seed: EditSeed,
    opening: AppCalendarEvent | undefined,
    keepDraft: KeepDraft,
  ): void {
    const send = (time: TypedTime, timeSeen?: EventTime): ReturnType<typeof updateEvent> =>
      updateEvent({
        id: target.id,
        ...changedFields(values, opening, seed),
        ...time,
        ...(timeSeen === undefined ? {} : { timeSeen }),
        ...keptPrivate(values),
      })
    const time = editTimeFields(values, seed.fixed, opening)
    persist(
      async () =>
        time.startAt === undefined || opening === undefined
          ? await send(time)
          : await saveOnCurrentTime({
              values: time,
              opening: timeOf(opening),
              send: ownDays.saving(target.id, send),
            }),
      (result) => {
        if (refusedForTime(result, false, keepDraft)) return
        if (!('error' in result)) return
        // Never saved, a chip has no stored row to have been deleted.
        const gone = result.error === NOT_FOUND && opening !== undefined
        toast.error(gone ? EVENT_GONE : EDIT_FAILED)
      },
      keepDraft,
    )
  }

  // Closing without saving re-seeds the grid (resyncToken interaction: an
  // immediate bump, no refresh): the library already applied the popover's
  // inline edit to its own copy, and the stored row is unchanged. A save ends
  // in refreshAndResync(), so editSavedRef keeps a close reported after it
  // from bumping a second time; opening the dialog resets the ref.
  function handleEditOpenChange(open: boolean): void {
    if (open) return
    setEditTarget(null)
    if (!editSavedRef.current) resyncNow()
    editSavedRef.current = false
  }

  function deleteNow(target: LibraryCalendarEvent): void {
    const refused = calendarReturn.holdDeleted()
    persist(
      () => deleteEvent({ id: target.id }),
      (result) => {
        if (!('error' in result)) return calendarReturn.announce(`Deleted ${target.title}.`)
        toast.error('Could not delete event')
        refused()
      },
      // No answer: the event is drawn again too.
      () => refused(true),
    )
  }

  function handleConfirmDelete(target: LibraryCalendarEvent): void {
    confirmedRef.current = true
    setDeleteTarget(null)
    deleteNow(target)
  }

  // A locked event reaches here only after the library's "This is a fixed
  // event" confirm (confirmLockedChange), so it is deleted at once rather than
  // asked about a second time; any other event asks here. It branches on the
  // LIBRARY event's `locked` — the flag the library confirmed on, toggled at
  // once by the chip — not the stored row, which lags until the refresh lands.
  function handleEventDelete(libEvent: LibraryCalendarEvent): void {
    if (libEvent.locked === true) deleteNow(libEvent)
    else setDeleteTarget(libEvent)
  }

  function handleDeleteOpenChange(open: boolean): void {
    if (!open) {
      setDeleteTarget(null)
      if (!confirmedRef.current) resyncNow()
      confirmedRef.current = false
    }
  }

  // Move and resize both land here, batched per task: a group drag fires one
  // onEventMove per selected event, and all of them persist in ONE moveEvents
  // call (one move per id; a later callback for the same id wins). The library
  // has already asked before touching a locked event (confirmLockedChange), so
  // a library-locked event (the flag it confirmed on) sends allowFixed.
  // A single series occurrence asks "This event / All in series" first (with
  // "Every <Weekday>" for a timed one dropped on its own date); a group drag
  // and a one-off do not. resyncToken: refreshAndResync() once per saved
  // scope, after its pending call settles; Cancel resyncNow() (the library
  // already moved the chip, the stored row is unchanged).
  const handleTimeChange = useMicrotaskBatch<LibraryCalendarEvent>((moved) => {
    const byId = new Map(moved.map((e) => [e.id, e]))
    const latest = [...byId.values()]
    const anyFixed = latest.some((e) => e.locked === true)
    const allowFixed = anyFixed ? { allowFixed: true } : {}
    // Every drop ends in its own re-seed, after the save's refresh or a Cancel.
    afterPress.drop()
    // As each chip was at the press: the time the write names as seen, whatever
    // rows have arrived since. A drop with no press reads the grid as it is.
    const grabbed = drawnRows.takeGrabbed()
    const drags = latest.map((e) => {
      const dropped = {
        startAt: new Date(e.start).toISOString(),
        endAt: new Date(e.end).toISOString(),
      }
      const row = events.find(({ id }) => id === e.id)
      const before = grabbed.get(e.id) ?? (row && drawnRows.shown(row))
      if (before === undefined) return { id: e.id, ...dropped, before, isBack: false }
      // The grid draws the drop as it reported it, until the save re-seeds it.
      drawnRows.drew({ ...before, start: dropped.startAt, end: dropped.endAt })
      const kept = dropKeepingClock(
        { startAt: before.start, endAt: before.end, allDay: before.allDay },
        dropped,
      )
      return { id: e.id, ...kept, before, isBack: kept !== dropped && isAt(before, kept) }
    })
    // Let go in the row and day it was in, off its quarter hour: nothing to save
    // or ask, only the chip to put back.
    if (drags.every(({ isBack }) => isBack)) {
      resyncNow()
      return
    }
    const [only] = drags
    const persisted = drags.length === 1 ? events.find((e) => e.id === only!.id) : undefined
    const saveMoves = (): void => {
      const moves = drags.map(({ before, id, startAt, endAt }) => ({
        id,
        startAt,
        endAt,
        ...(before === undefined ? {} : { opening: timeOf(before) }),
      }))
      let written: readonly EventTime[] = []
      persist(
        () =>
          saveMovesOnCurrentTime({
            moves,
            send: ownDays.moving((sent) => {
              written = sent.map(({ startAt, endAt, timeSeen }) => ({
                startAt,
                endAt,
                allDay: timeSeen?.allDay === true,
              }))
              return moveEvents({ moves: sent, ...allowFixed })
            }),
          }),
        (result) => {
          // A group moves whole or not at all, so its refusal names no one time.
          if (moves.length > 1 && timeRefusalOf(result) !== null) toast.error(NOTHING_MOVED)
          else if (refusedForTime(result, false)) return
          else if ('error' in result) toast.error(moveFailureText(result.error, moves))
          else sayIfLandedElsewhere(moves, written)
        },
      )
    }
    if (persisted?.seriesId == null) {
      saveMoves()
      return
    }
    const { seriesId } = persisted
    const row = withTime(persisted, timeOf(only!.before!))
    const weekday = scopeWeekday(row, (zone) =>
      dayTimeFits(zone, only!.startAt, row.start, row.allDay === true),
    )
    const { startAt, endAt } = only!
    const opening = timeOf(row)
    // The question a refused save may ask hands focus back here.
    editedPlans.remember()
    void seriesScope.ask({ title: persisted.title, action: 'move', weekday }).then((scope) => {
      if (scope === null) resyncNow()
      else if (scope === 'one') saveMoves()
      else if (scope === 'day') {
        // Offered only for an occurrence with a link (`scopeWeekday`).
        const zone = seriesLinkByEvent.get(only!.id)!.timeZone
        const asked = storedWeekday(zone, row.id, opening)
        const fits = (current: EventTime, time: TypedTime): boolean =>
          weekdayStillFits(zone, asked, ownDays.stored(row.id, current), time)
        saveSeriesDay(
          { eventId: only!.id, ...allowFixed },
          { timed: { values: { startAt, endAt }, opening, fits }, dropped: { startAt, endAt } },
          MOVE_FAILED,
        )
      } else {
        const dropped = { startAt, endAt, allDay: row.allDay }
        const moved = ownDays.inSeries(row.id, seriesZoneOf(row.id), dropped, opening)
        saveAllInSeries(
          seriesId,
          { eventId: only!.id, startAt: moved.startAt, endAt: moved.endAt, ...allowFixed },
          { timed: { values: {}, opening } },
          MOVE_FAILED,
        )
      }
    })
  })

  function handleGridPress(event: React.PointerEvent): void {
    // A portal's press bubbles here too (the Fixed question, say); no drag starts there.
    if (!event.currentTarget.contains(event.target as Node)) return
    drawnRows.grabbed()
    // Another button's release can be lost to the context menu.
    if (event.button === 0) afterPress.press()
  }

  // The chip's complete circle fires onEventToggleComplete with the TOGGLED
  // event (the library flips `completed` before calling back), so
  // `libEvent.completed` is the direction the user wants NOW.
  function handleEventToggleComplete(libEvent: LibraryCalendarEvent): void {
    const isCompleting = libEvent.completed === true
    persist(
      () => updateEvent({ id: libEvent.id, status: isCompleting ? 'completed' : 'pending' }),
      (result) => {
        if ('error' in result) {
          toast.error(isCompleting ? 'Could not mark complete' : 'Could not mark incomplete')
        }
      },
    )
  }

  // The chip's lock affordance (library-owned) bubbles up as onEventToggleLock
  // and toggles Fixed. The library has already flipped its own copy, so persist
  // THAT state (`libEvent.locked`): the stored row lags until the refresh lands,
  // and flipping it would leave a second press before then disagreeing with the chip.
  function handleToggleLock(libEvent: LibraryCalendarEvent): void {
    persist(
      () => updateEvent({ id: libEvent.id, fixed: libEvent.locked === true }),
      (result) => {
        if ('error' in result) toast.error('Could not update Fixed — calendar restored')
      },
    )
  }

  // A plain drag-create stays inside one day and fires one onEventCreate; a
  // Shift drag across days fires one per day in the same task. Batched per
  // task: a batch that is one weekly rule (`deriveDaySeries`: same title,
  // fields, start and length on distinct days spanning under a week) persists
  // as ONE series via createDaySeries (cybond-specs#26); any other batch of
  // several via ONE createEvents call, a single payload via createEvent. No
  // activity picker is wired, so every row is plain: a one-off is untracked,
  // and the day series is tracked, as every new series is by default (#798).
  // The short form shows no sharing, so a create names none and the server
  // applies the stored account default. A Duplicate sends its source's sharing
  // (private with both switches off for a source not in `events`) and the source's
  // id: the server caps the copy at the source's current sharing. resyncToken:
  // refreshAndResync() once per batch, so the library's N optimistic chips
  // re-seed from the fresh rows (the series' generated occurrences, or the
  // one-offs).
  const handleEventCreate = useMicrotaskBatch<EventCreateSubmitPayload>((payloads) => {
    const rule = deriveDaySeries(payloads)
    const form = openCreateForm(duplicate?.sourceId, shareDetailsByDefault)
    const sharing = duplicate?.sharing ?? {}
    setDuplicate(null)
    if (rule) {
      const first = payloads[0]!
      persist(
        () =>
          createDaySeries({
            title: first.title,
            color: first.color ?? null,
            location: first.location ?? null,
            description: first.description ?? null,
            ...sharing,
            duplicateOf: form.duplicateOf,
            ...rule,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
        (result) => {
          if ('error' in result) toast.error('Could not create events — calendar restored')
          else calendarReturn.announce(SAVED_NOTE)
        },
      )
      return
    }
    // An all-day create is stored as its day's 00:00–23:59, not the grid's
    // exclusive next-day midnight (inlineCreateTimes).
    const inputs = payloads.map((payload) => ({
      title: payload.title,
      ...inlineCreateTimes(payload),
      allDay: payload.allDay ?? false,
      color: payload.color ?? null,
      location: payload.location ?? null,
      description: payload.description ?? null,
      ...sharing,
    }))
    // The popover has closed: a single create is kept in the full form.
    createOneOffs(form, inputs, () => {
      if (inputs.length === 1) keepNewEvent(form, inputs[0]!, null)
    })
  })

  // The kept draft's form while its dialog is open: its next save is the same create.
  const keptForm = React.useRef<CreateForm | null>(null)

  function keepNewEvent(
    form: CreateForm,
    values: Partial<EventFormValues>,
    returnFocus: HTMLElement | null,
  ): void {
    openDraft(() => {
      dialogReturnFocus.current = returnFocus
      // Nothing to go back to: the Add button, as for a template's form.
      if (returnFocus === null) setOpenedFromTemplate(true)
      keptForm.current = form
      setNewEventKept(true)
      setNewEventDefaults(values)
    })
  }

  // Header Add menu (Event / Habit) submit. Present `values.recurrence` routes
  // to createSeries, absent/null to createEvent; `tracked`/`weeklyTarget` ride
  // along on either. "Repeat on…" days (cybond-specs#19) make one independent
  // event per day in ONE createEvents call. resyncToken: every path ends in
  // refreshAndResync(), so the new rows appear once the refresh lands. A save
  // that is refused, has no answer or comes from an older build (#49) opens the
  // dialog again over what was typed, with the same element to hand focus back
  // to on close.
  function handleNewEventSubmit(values: EventFormValues): void {
    const returnFocus = dialogReturnFocus.current
    const form = keptForm.current ?? openCreateForm(undefined, shareDetailsByDefault)
    keptForm.current = null
    const keepDraft = (): void => keepNewEvent(form, values, returnFocus)
    setNewEventKept(false)
    setNewEventDefaults(null)
    if (values.recurrence) {
      const input = toSeriesSubmitInput({ ...values, seriesId: form.seriesId })
      const failure = 'Could not create series — calendar restored'
      const { duplicateOf } = form
      const save = (): ReturnType<typeof createSeries> => createSeries({ ...input, duplicateOf })
      persistCreate(form, 'series', save, failure, keepDraft)
      return
    }
    createOneOffs(form, toRepeatOnCreateInputs(values), keepDraft)
  }

  function newEventValues(): Partial<EventFormValues> {
    return { ...nextFullHourRange(), allDay: false }
  }

  function openNewEvent(): void {
    // The `c` shortcut: the closed form returns to whatever had focus.
    const nothing = focusFell()
    dialogReturnFocus.current = nothing ? null : (document.activeElement as HTMLElement)
    setOpenedFromTemplate(nothing)
    setNewEventDefaults(newEventValues())
  }

  // The Add trigger that opened the menu, and the one a dialog opened from that
  // menu hands focus back to on close: its menu item is gone by then and the
  // dialog has no trigger of its own.
  const addTrigger = React.useRef<HTMLElement | null>(null)
  const dialogReturnFocus = React.useRef<HTMLElement | null>(null)
  function rememberAddTrigger(event: React.SyntheticEvent<HTMLElement>): void {
    addTrigger.current = event.currentTarget
  }
  // The hidden word is `display: none`, so it has no width.
  const addWordRef = React.useRef<HTMLSpanElement>(null)
  function isAddWordShown(): boolean {
    return (addWordRef.current?.offsetWidth ?? 0) > 0
  }
  function openFromAddMenu(values: Partial<EventFormValues>): void {
    dialogReturnFocus.current = addTrigger.current
    setNewEventDefaults(values)
  }
  // A form opened by a template link, or by `c` with nothing focused, has no
  // element to go back to, and focus would fall: it goes to the visible Add button.
  const [openedFromTemplate, setOpenedFromTemplate] = useState(false)
  React.useEffect(() => {
    if (newEventDefaults !== null) return
    if (dialogReturnFocus.current !== null) dialogReturnFocus.current.focus()
    else if (openedFromTemplate) focusAddButton()
    dialogReturnFocus.current = null
  }, [newEventDefaults, openedFromTemplate])

  // After the closing form's own focus effects, which would take the next draft's.
  const formOpen = editTarget !== null || newEventDefaults !== null || seriesScope.asking
  React.useEffect(() => {
    formOpenRef.current = formOpen
    if (!formOpen) openNextDraft()
  }, [formOpen, openNextDraft])

  // The live address decides, not the prop alone: the param goes before the form
  // opens, so neither Strict Mode's second effect, nor a refresh, nor Back to a page
  // the router kept opens it again.
  const openFromTemplate = React.useEffectEvent((key: string): void => {
    const template = officialTemplate(key)
    if (template === null || !takeParam('template', template.key)) return
    afterPageTransition(() => {
      setOpenedFromTemplate(true)
      setNewEventDefaults(officialTemplateValues(template, shareDetailsByDefault))
    })
  })
  React.useEffect(() => {
    if (!isClient || newEventTemplateKey === undefined) return
    // The address is read and rewritten once mounted: a render can do neither.
    openFromTemplate(newEventTemplateKey)
  }, [isClient, newEventTemplateKey])

  // Move on a session page (cybond-specs#2): the same once-only rule.
  const openFromMoveLink = React.useEffectEvent((id: string): void => {
    const linked = libraryEvents.find((e) => e.id === id)
    if (linked === undefined || !takeParam('event', id)) return
    afterPageTransition(() => {
      editOpenedByLink.current = true
      handleEventEdit(linked)
    })
  })
  React.useEffect(() => {
    if (!isClient || openEventId === undefined) return
    openFromMoveLink(openEventId)
  }, [isClient, openEventId])

  function handleNewEventOpenChange(open: boolean): void {
    if (open) return
    keptForm.current = null
    setNewEventKept(false)
    setNewEventDefaults(null)
  }

  // A createRequest-opened (Duplicate) popover dismissed WITHOUT submit: clear
  // the duplicate and resync. The submit path resyncs via onEventCreate instead,
  // so this fires only on a genuine dismiss (no double-refresh).
  function handleCreateRequestDismiss(): void {
    setDuplicate(null)
    refreshAndResync()
  }

  // The popover's "Duplicate" action fires with the source event; reopen the
  // create popover at the same bounds, seeding its fields via `draft`. The
  // popover shows no sharing, so the source's is held here for that create.
  // Pure state (no server write) — persistence happens only if the user submits,
  // through onEventCreate. A source not in `events` (one just created, whose
  // stored row has not landed here yet) has no known sharing: its copy goes
  // out private with both switches off. Either way the server caps the copy
  // at the source's current sharing (src/server/duplicate-sharing.ts).
  function handleEventDuplicate(libEvent: LibraryCalendarEvent): void {
    const source = events.find((e) => e.id === libEvent.id)
    setDuplicate({
      request: {
        slot: { start: libEvent.start, end: libEvent.end },
        draft: {
          title: libEvent.title,
          color: libEvent.color,
          location: libEvent.location,
          description: libEvent.description,
        },
      },
      sharing:
        source === undefined
          ? SHARES_NOTHING
          : {
              visibility: source.visibility,
              locationVisible: source.locationVisible ?? false,
              descriptionVisible: source.descriptionVisible ?? false,
            },
      sourceId: libEvent.id,
    })
  }

  // Month is read-only here (no drag or toolbar, selection held empty): a tap
  // on a day or a pill opens that day in Day view, where the grid's own
  // actions live.
  // resyncToken interaction: Month takes no token. It re-seeds from
  // `libraryEvents` whenever a refresh delivers new rows (memoized identity).
  // The column views keep the ONE WeekCalendarView mount across Day / 3 days /
  // Week (same element, only `dayCount` and `date` change), so the token
  // stays its only re-seed path; switching to Month and back remounts it,
  // which seeds from the current events prop.
  //
  // A date-picker pick (cybond-specs#27) is marked by CSS alone: the wrapper
  // names the picked day's column (and Month row) and globals.css tints the
  // library's matching cells. No prop of either view changes, so no re-seed.
  //
  // Month fills the page's height (cybond-specs#25): the wrapper grows into
  // the navigator's column, and MONTH_FILL_CLASS stretches the library's grid
  // and shares the height between its week rows. Each row keeps the library's
  // own min height, so a short viewport (a phone) scrolls instead of squeezing.
  function renderView(nav: CalendarNav): React.ReactNode {
    return (
      <>
        <DropDuplicateOnMove
          place={`${nav.view}|${nav.anchor.toDateString()}`}
          drop={setDuplicate}
        />
        <FollowCalendar follow={calendarReturn.follow} view={nav.view} anchor={nav.anchor} />
        {renderGrid(nav)}
      </>
    )
  }

  function renderGrid(nav: CalendarNav): React.ReactNode {
    const cell = nav.picked === null ? null : pickedCell(nav.view, nav.anchor, nav.picked)
    if (nav.view === 'month') {
      return (
        <div
          data-testid="month-calendar"
          data-picked-row={cell?.row}
          data-picked-column={cell?.column}
          className="flex grow flex-col"
        >
          <MonthCalendarView
            className={MONTH_FILL_CLASS}
            date={nav.anchor}
            events={libraryEvents}
            use24h={use24h}
            selectedEventIds={NO_SELECTION}
            onDayClick={nav.openDay}
            onEventClick={(e) => nav.openDay(new Date(e.start))}
          />
        </div>
      )
    }
    const columnView = nav.view
    const isWeek = columnView === 'week'
    // Week keeps a sideways scroller from md (iPad portrait with the sidebar
    // open squeezes seven columns); Day and 3 days fit any width.
    return (
      // guardShiftOnChips: Shift on a chip is a plain press (cybond-specs#26);
      // Shift on an empty cell still spans days.
      <div
        ref={guardShiftOnChips}
        onClickCapture={drawnRows.pressed}
        onPointerDownCapture={handleGridPress}
        data-testid="week-calendar"
        data-picked-column={cell?.column}
        className={cn(isWeek && 'md:overflow-x-auto')}
      >
        <div className={cn(isWeek && 'md:min-w-[640px]')}>
          <GridSeed token={resyncToken} rows={events} onSeed={drawnRows.seeded} />
          <ClientWeekCalendar
            dayCount={VIEW_DAYS[columnView]}
            // The library draws from `date`, the window's first day: 3 days are
            // anchored on their middle day, Week on its second (#754), and
            // `weekAlign="date"` keeps 7 days from snapping to a Sunday.
            date={gridStart(columnView, nav.anchor)}
            weekAlign="date"
            hideNav
            // The library's nav is hidden; this reports a swipe on Day / 3 days
            // as the new grid start, which maps back to the anchor.
            onDateChange={(next) => nav.goTo(anchorFromGridStart(columnView, next))}
            resyncToken={resyncToken}
            events={libraryEvents}
            onEventMove={handleTimeChange}
            onEventResize={handleTimeChange}
            onEventDelete={handleEventDelete}
            // Ctrl/Cmd+Z after a delete draws the event again from the library's
            // own history, stored or not: the stored rows win.
            onEventRestore={resyncNow}
            onEventEdit={handleEventEdit}
            onEventClick={handleAllDayClick}
            onEventDuplicate={handleEventDuplicate}
            onEventCreate={handleEventCreate}
            // A mouse or pen on a chip's right edge shrinks it, so a drag beside
            // it creates (cybond-specs#32); touch is unchanged.
            hoverShrinkCreate
            onEventToggleComplete={handleEventToggleComplete}
            onEventToggleLock={handleToggleLock}
            lockLabel="Mark fixed"
            unlockLabel="Unmark fixed"
            confirmLockedChange={fixed.confirm}
            // Multi-select (cybond-specs#19): Ctrl/Cmd+click or a long-press
            // selects, and on touch a tap adds or removes once something is
            // selected; the toolbar's bulk actions end in refreshAndResync.
            selectionToolbar={(ctx) => (
              <SelectionToolbar
                ctx={ctx}
                confirmFixed={fixed.confirm}
                onChanged={() => {
                  // Only a saved line: a delete has just said its own.
                  calendarReturn.retract(SAVED_NOTE)
                  refreshAndResync()
                }}
                onDeleted={calendarReturn.eventsDeleted}
                ownDays={ownDays}
              />
            )}
            createRequest={duplicate?.request}
            onCreateRequestDismiss={handleCreateRequestDismiss}
            hourStart={hourStart}
            hourCount={hourCount}
            // Hidden sleeping hours hold the grid to wake..bedtime (#761): an
            // event in them, Sleep included, never stretches it, and one
            // crossing an edge is drawn cut there. Shown, the whole day is the
            // window (the library ignores this while sleepEnabled).
            fixedWindow={!showFullDay}
            // Today's wider column in Week and 3 days (#762), the navigator's
            // transient state; the library ignores it at dayCount 1.
            expandedDate={nav.expandedDate}
            // A day-header click's own hold (3fr) wins over it; the navigator
            // hears of it here, so Today reads not pressed meanwhile (#791).
            onExpandedDayChange={nav.onExpandedDayChange}
            sleepEnabled={sleepEnabled}
            sleepStart={sleepStart}
            sleepEnd={sleepEnd}
            dayWindows={dayWindows}
            use24h={use24h}
            renderEventPopover={(e) => {
              const hasPlan = sessionSummaries[e.id] !== undefined
              const views = detailViews[e.id]
              const seriesLink = seriesLinkByEvent.get(e.id)
              const fixed = e.locked === true
              if (!fixed && seriesLink === undefined && !hasPlan && views === undefined) {
                return null
              }
              return (
                <>
                  {fixed && <FixedPopoverRow />}
                  {seriesLink !== undefined && (
                    <SeriesPopoverRow link={seriesLink} className="px-3 pb-2" />
                  )}
                  {hasPlan && <SessionPopoverBlock eventId={e.id} />}
                  {views !== undefined && <EventDetailsView views={views} />}
                </>
              )
            }}
          />
        </div>
      </div>
    )
  }

  // One Add menu (44px), which ends the navigator's one-row header at every width (#803).
  // Non-modal, so its siblings never sit aria-hidden around focusable controls
  // (axe aria-hidden-focus).
  const addMenu = (
    <DropdownMenu modal={false}>
      <IconTooltip label={ADD_LABEL} isRedundant={isAddWordShown}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon"
            // The word joins the icon once the header has room (53rem, the
            // navigator's widest tier); the name is that word at every width.
            className="h-11 w-11 shrink-0 gap-2 @min-[53rem]:w-auto @min-[53rem]:px-4"
            aria-label={ADD_LABEL}
            data-calendar-add=""
            onPointerDown={rememberAddTrigger}
            onKeyDown={rememberAddTrigger}
          >
            <Plus className="size-5" aria-hidden="true" />
            <span ref={addWordRef} className="@max-[53rem]:hidden">
              {ADD_LABEL}
            </span>
          </Button>
        </DropdownMenuTrigger>
      </IconTooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => openFromAddMenu(newEventValues())}>
          Event
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openFromAddMenu(newHabitDefaults(dayWindows))}>
          Habit
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

  // The stored row behind the edit dialog. Save as template re-reads the event
  // by id, so it is offered only for an event of mine already in `events`
  // (not an optimistic chip still saving).
  const editedEvent = editTarget === null ? undefined : events.find((e) => e.id === editTarget.id)
  const saveEditedAsTemplate =
    editedEvent === undefined || saveEventAsTemplate === undefined
      ? undefined
      : (name: string): Promise<SaveTemplateResult> =>
          saveEventAsTemplate({ eventId: editedEvent.id, name })
  const editOpening =
    editTarget === null ? undefined : toEventFormValues(editTarget, editStored, editSeed)
  // What the edit dialog compares with: the stored event as the dialog
  // opened with it, even under a kept draft (#49), so a resubmitted draft still
  // sends its details and Fixed. The time is the stored one, so the dialog holds
  // a move made in the popover to its rules.
  const editBaseline =
    editOpening && editStored ? { ...editOpening, ...timeOf(editStored) } : editOpening

  return (
    <>
      {/* First: the page's column spaces every child but the last, so a hidden
          line placed last would push the calendar taller. It has no status role,
          which the page's own lines have, and says saves and deletes. */}
      <p aria-live="polite" data-saved-announcer="" className="sr-only">
        {calendarReturn.announcement}
      </p>
      {/* The first-run cue: a row of its own, 16px over the header (which
          holds every control, #803), only while the calendar is empty. It
          reads the persisted `events` prop, so an optimistic drag-create
          keeps it until the refresh lands. */}
      {events.length === 0 && (
        <div className="mb-4 flex">
          <p
            data-testid="calendar-empty-cue"
            className="text-muted-foreground flex items-start gap-2 text-sm"
          >
            <CalendarPlus className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {calendarConnected ? (
              <span>Your calendar is empty. Add an event or a habit.</span>
            ) : (
              <span>
                Your calendar is empty. Add an event or a habit, or connect Google Calendar in{' '}
                <Link
                  href="/settings?from=calendar#integrations"
                  className="text-foreground font-medium underline underline-offset-4"
                >
                  Settings
                </Link>
                .
              </span>
            )}
          </p>
        </div>
      )}

      {isClient ? (
        <CalendarNavigator
          initialView={view}
          initialDate={date}
          eventStarts={eventStarts}
          onCreate={openNewEvent}
          showSleep={showFullDay}
          onShowSleepChange={setShowFullDay}
          addMenu={addMenu}
        >
          {renderView}
        </CalendarNavigator>
      ) : (
        // Server render and hydration: the navigator reads localStorage and
        // the width, and the grid the viewer's zone (issue #98).
        <CalendarViewSkeleton
          events={libraryEvents}
          hourCount={hourCount}
          sleepEnabled={sleepEnabled}
          dayWindows={dayWindows}
          asleepRows={asleepRows}
          onEventClick={handleAllDayClick}
        />
      )}

      {editTarget !== null && (
        <EventFormDialog
          // One event's fields must never carry over to another's form.
          key={editTarget.id}
          open
          mode="edit"
          onOpenChange={handleEditOpenChange}
          initialValues={{ ...editOpening, ...editDraft }}
          baselineValues={editBaseline}
          openedUnsaved={editOpenedUnsaved}
          onSubmit={(values) => handleEditSubmit(editTarget, values)}
          isPending={isPending}
          use24h={use24h}
          showRecurrence={false}
          defaultVisibility={defaultVisibility}
          shareDetailsByDefault={shareDetailsByDefault}
          myTemplates={myTemplates}
          onSaveAsTemplate={saveEditedAsTemplate}
          imported={
            editedEvent === undefined
              ? undefined
              : importNoteApplies(
                  editedEvent.imported,
                  ownDays.stored(editedEvent.id, timeOf(editedEvent)).startAt!,
                )
          }
          importLinked={editedEvent?.importLinked}
          offerKeepPrivate={editDraft?.keepPrivate !== false && editedEvent?.offerKeepPrivate}
          seriesOccurrence={editedEvent?.seriesId != null}
          seriesLink={editedEvent === undefined ? undefined : seriesLinkByEvent.get(editedEvent.id)}
        />
      )}

      {newEventDefaults !== null && (
        <EventFormDialog
          open
          mode="create"
          onOpenChange={handleNewEventOpenChange}
          initialValues={newEventDefaults}
          openedUnsaved={newEventKept}
          onSubmit={handleNewEventSubmit}
          isPending={isPending}
          use24h={use24h}
          showRepeatOn
          defaultVisibility={defaultVisibility}
          shareDetailsByDefault={shareDetailsByDefault}
          myTemplates={myTemplates}
        />
      )}

      <AlertDialog open={deleteTarget !== null} onOpenChange={handleDeleteOpenChange}>
        <AlertDialogContent
          className={DIALOG_GUTTER_CLASS}
          onCloseAutoFocus={calendarReturn.onCloseAutoFocus}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete event</AlertDialogTitle>
            <AlertDialogDescription>
              {`Delete "${deleteTarget?.title ?? ''}"? ${
                events.find((e) => e.id === deleteTarget?.id)?.seriesId == null
                  ? 'This removes the event.'
                  : 'This event repeats. Only this one is deleted.'
              }`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleteTarget && handleConfirmDelete(deleteTarget)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {fixed.dialog}
      {seriesScope.dialog}
      {editedPlans.dialog}
    </>
  )
}
