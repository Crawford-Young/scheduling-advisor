'use client'
import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  buttonVariants,
  toast,
} from '@/lib/ui'
import {
  EventFormDialog,
  type EventFormRecurrence,
  type EventFormValues,
} from '@/components/forms/event-form-dialog'
import { ownDaysOf } from '@/components/calendar/own-days'
import { editTimeFields, type TypedTime } from '@/components/forms/event-form-submit'
import { saveOnCurrentTime, timeRefusalOf } from '@/components/forms/save-on-current-time'
import { byDayAndSlot } from '@/components/forms/per-day-fields'
import { typedOverSeries, type TypedSeries } from './series-draft'
import { useEventTemplates } from '@/components/events/event-templates-context'
import { useFixedConfirm } from '@/components/calendar/fixed-confirm'
import { useReturnFocus } from '@/lib/use-return-focus'
import { cn } from '@/lib/utils'
import { useKeptFixedCount } from '@/components/habits/use-kept-fixed-count'
import { rememberSavedRule, withSavedRule } from '@/components/habits/saved-rules'
import { useAddedCount } from '@/components/habits/use-added-count'
import { keptFixedLine } from '@/lib/kept-fixed-line'
import {
  addedCountLine,
  addedKeptLine,
  NONE_ADDED,
  type AddedAtDeleteCount,
} from '@/lib/series-added'
import { changedText } from '@/lib/changed-text'
import { changedDetails, changedSharing, sharedChanges, sharingSeed } from '@/lib/changed-sharing'
import { detailsBase } from '@/lib/details-merge'
import { sameDetails } from '@/lib/detail-blocks-draft'
import { localWallClockMinutes } from '@/lib/local-wall-clock'
import { changedFields } from '@/lib/series-scope-edit'
import { slotEnd, wallClockToUtc } from '@/lib/series-generation'
import { sessionsPerWeek } from '@/lib/weekly-target'
import { SERIES_FIXED } from '@/lib/fixed-refusals'
import { OCCURRENCES_UPDATE_ERROR, SERIES_DELETE_FAILED } from '@/lib/schemas/event-bulk'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  SERIES_SLOT_CLASH_ERROR,
  type AddedAtDelete,
  type SeriesFreq,
  type UpdateSeries,
} from '@/lib/schemas/series'
import {
  EVENT_GONE,
  NOT_FOUND,
  SERIES_CHANGED,
  SERIES_GONE,
  SERIES_SLOTS_IMPORTED,
  SERIES_TIMES_CHANGED,
  isFixedSessionInTheWay,
} from '@/lib/refusals'
import { variantAt } from '@/lib/series-slots'
import { currentTimeOf, timeRefusalText, type EventTime } from '@/lib/time-changed'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { RemindMinutesBefore } from '@/lib/schemas/reminders'
import {
  BASE_SLOT,
  type DayVariant,
  type SentDayVariant,
  type SeriesSlot,
} from '@/lib/schemas/series-variants'
import { importNoteApplies } from '@/lib/google-import'
import { updateEvent, deleteEvent } from '@/server/actions/events'
import { updateSeries, deleteSeries } from '@/server/actions/series'
import { useEditedPlansConfirm } from '@/components/calendar/edited-plans-confirm'
import { editedPlansOf } from '@/lib/edited-plans'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { focusFell } from '@/components/events/focus-fell'

const DELETE_EVENT_TITLE = 'Delete this event?'
const DELETE_EVENT_DESCRIPTION = 'This cannot be undone.'

type EventStatus = 'pending' | 'completed'

interface ConfirmDeleteDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly description: string
  readonly onConfirm: () => void
  /** Returns focus to the button that opened it (the dialog has no Trigger). */
  readonly onCloseAutoFocus: (event: Event) => void
}

/** Confirm dialog for a single event delete. */
function ConfirmDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  onConfirm,
  onCloseAutoFocus,
}: ConfirmDeleteDialogProps): React.JSX.Element {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction aria-label="Confirm delete" onClick={onConfirm}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const TITLE_TOO_LONG = `A title can be up to ${MAX_TITLE_LENGTH} characters`

/** True when a save was refused for its title (a field error from the schema). */
function refusedTitle(error: unknown): boolean {
  const fieldErrors = (error as { readonly fieldErrors?: { readonly title?: unknown } } | null)
    ?.fieldErrors
  return fieldErrors?.title !== undefined
}

/** The Fixed and tracking values a series dialog is seeded with when it opens. */
interface SeriesFlags {
  readonly fixed: boolean
  readonly tracked: boolean
  readonly weeklyTarget: number | null
}

function seriesFlags(series: SeriesActionsRow): SeriesFlags {
  return { fixed: series.fixed, tracked: series.tracked, weeklyTarget: series.weeklyTarget }
}

/**
 * The weekly target the dialog SHOWS when it opens: the stored one, or for a
 * tracked series stored with none (Google-imported, or tracked from the Events
 * row switch) the rule's sessions per week, which is all the field can show.
 * A save compares the submitted target with this, not the stored null (#944).
 */
function shownWeeklyTarget(series: SeriesActionsRow): number | null {
  if (series.weeklyTarget !== null || !series.tracked) return series.weeklyTarget
  return sessionsPerWeek(series.freq, series.weekdays ?? [])
}

/**
 * The Fixed and tracking keys of a series save, each present only when the
 * person changed it in the dialog (#933); the tracking keys only when the
 * dialog emitted them (it does whenever it shows the tracking fields), so an
 * edit never clears them by omission. A key left as seeded is not sent, so
 * a Fixed or Tracked switch flipped elsewhere since the dialog opened (the
 * Events row's tracked switch) stands, and a stale `fixed: false` never lifts
 * updateSeries' guard on a rule change to a series fixed since then. The
 * target is compared with what the dialog showed (`shownWeeklyTarget`), so a
 * derived number the person left alone is never frozen as their goal (#944).
 */
function changedSeriesFlags(
  values: EventFormValues,
  seeded: SeriesFlags,
  seededTarget: number | null,
): Partial<SeriesFlags> {
  const { fixed, tracked } = values
  // The dialog emits the target beside `tracked`, null when it is not a habit.
  const weeklyTarget = values.weeklyTarget ?? null
  return {
    ...(fixed !== undefined && fixed !== seeded.fixed ? { fixed } : {}),
    ...(tracked !== undefined && tracked !== seeded.tracked ? { tracked } : {}),
    ...(tracked !== undefined && weeklyTarget !== seededTarget ? { weeklyTarget } : {}),
  }
}

/** The fields a weekday's variant may hold besides its weekday and details. */
const VARIANT_VALUE_KEYS = ['title', 'description', 'startMinutes', 'durationMin'] as const

/** Whether two variants hold the same details, or both have none of their own. */
function sameOwnDetails(a: DayVariant | undefined, b: DayVariant): boolean {
  if (a?.details === undefined || b.details === undefined) return a?.details === b.details
  return sameDetails(a.details, b.details)
}

/** Whether two variants hold the same fields, key order ignored; an absent one holds none. */
function sameVariant(a: DayVariant | undefined, b: DayVariant): boolean {
  if (a === undefined) return false
  return VARIANT_VALUE_KEYS.every((key) => a[key] === b[key]) && sameOwnDetails(a, b)
}

/** The variant of `variant`'s weekday and time of the day in `list`, if any. */
function sameDayTime(
  list: readonly DayVariant[],
  { weekday, slot }: Pick<DayVariant, 'weekday' | 'slot'>,
): DayVariant | undefined {
  return variantAt(list, weekday, slot ?? BASE_SLOT)
}

/** The weekday's fields without its details, which stay as stored. */
function keepingDetails(variant: DayVariant): SentDayVariant {
  const sent: SentDayVariant = { ...variant, keepDetails: true }
  delete sent.details
  return sent
}

/**
 * The Per day weekdays a series save changed (#932), compared with the list
 * the dialog opened with, in weekday order: each changed or added weekday's
 * variant whole, and a weekday cleared in the dialog as the bare weekday, with
 * its slot when it is for an extra time of the day (cybond-specs#58).
 * Details the person left alone are not sent, only that they stay
 * (`keepDetails`): a check-in may have moved the plan in them since.
 * updateSeries merges them over the variants as stored, so another weekday's
 * variant written since the dialog opened (an "Every <Weekday>" edit) stands.
 */
function changedDayVariants(
  edited: readonly DayVariant[],
  seeded: readonly DayVariant[],
): SentDayVariant[] {
  const changed = edited.flatMap((after) => {
    const before = sameDayTime(seeded, after)
    if (sameVariant(before, after)) return []
    return [sameOwnDetails(before, after) ? keepingDetails(after) : after]
  })
  const cleared = seeded
    .filter((variant) => sameDayTime(edited, variant) === undefined)
    .map(({ weekday, slot }) => ({ weekday, ...(slot === undefined ? {} : { slot }) }))
  return [...changed, ...cleared].sort(byDayAndSlot)
}

/**
 * The blocks whose Shared "Per day" changed on each weekday, and time of it, it
 * sends with a list of its own; no key without one. One that opened with no own
 * list had the series' blocks.
 */
function variantsSharedChanged(
  sent: readonly DayVariant[],
  seeded: readonly DayVariant[],
  seriesDetails: readonly DetailBlock[],
): Pick<UpdateSeries, 'dayVariantsSharedChanged'> {
  const changed = sent.flatMap((variant) => {
    const { weekday, slot, details } = variant
    if (details === undefined) return []
    const opened = sameDayTime(seeded, variant)?.details ?? seriesDetails
    const ids = sharedChanges(details, opened)
    const base = detailsBase(details, opened)
    return [{ weekday, ...(slot === undefined ? {} : { slot }), ids, base }]
  })
  return changed.length > 0 ? { dayVariantsSharedChanged: changed } : {}
}

// ── Event rows (one-off events — never habits) ────────────────────────────────────────────────────────

/** Serialized standalone-event row consumed by the one-off section controls. */
export interface EventActionsRow {
  readonly id: string
  readonly title: string
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly color: string | null
  readonly location: string | null
  readonly description: string | null
  readonly status: EventStatus
  /** Who can see this event when it surfaces on someone else's profile view. */
  readonly visibility: Visibility
  /** Per-detail sharing (cybond-specs#8); seeds the dialog's Shared toggles. */
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** Fixed (cybond-specs#9); seeds the dialog's Fixed switch. */
  readonly fixed: boolean
  /** Persisted detail blocks (validated server-side); seeds the edit dialog. */
  readonly details: readonly DetailBlock[]
  /** Reminder lead time (cybond-specs#5); seeds the dialog's Remind me select. */
  readonly remindMinutesBefore: RemindMinutesBefore | null
  /**
   * A Google change would rewrite this row while it is not fixed (#444); the
   * edit dialog then says so. The only fact of the import the client gets.
   */
  readonly imported: boolean
}

export interface UseEventActionsArgs {
  readonly event: EventActionsRow
  /** Tracked as the row shows it now; the edit dialog offers Remind me to a tracked event. */
  readonly tracked: boolean
  /** Display event times as 24-hour in the event dialog. */
  readonly use24h?: boolean
  /** Account default for the Shared flag of blocks added in the edit dialog. */
  readonly shareDetailsByDefault?: boolean
  /** Told when a complete or pending save lands, before the page refreshes. */
  readonly onCompleteSaved?: (event: EventActionsRow, completed: boolean) => void
  /**
   * Called once the event is deleted, before the list is read again; `unanswered`
   * when it may or may not have been.
   */
  readonly onDeleted?: (unanswered?: boolean) => void
}

export interface UseEventActionsResult {
  readonly isPending: boolean
  readonly isComplete: boolean
  readonly completeLabel: string
  readonly handleComplete: () => void
  readonly openEdit: () => void
  readonly openDelete: () => void
  readonly dialogs: React.ReactNode
}

/** An event's stored time, as a save names the one it was worked out from. */
function timeOf({ startAt, endAt, allDay }: EventActionsRow): EventTime {
  return { startAt, endAt, allDay }
}

/** Reads the page again after a save with no answer, once the server can be reached. */
function useCatchUp(startTransition: React.TransitionStartFunction): () => void {
  const router = useRouter()
  return useRefreshWhenReachable(() => startTransition(() => router.refresh()))
}

interface OwnDaysRow {
  readonly ownDays: ReturnType<typeof ownDaysOf>
  readonly shown: EventActionsRow
}

/**
 * The event as its row shows it, an all-day one on its own dates in this zone:
 * the dialog and its messages work with that, and `ownDays` names the stored
 * time behind it to the server.
 */
function ownDaysRow(event: EventActionsRow): OwnDaysRow {
  const { id, startAt, endAt, allDay } = event
  const timed = startAt === null || endAt === null
  const ownDays = ownDaysOf(timed ? [] : [{ id, start: startAt, end: endAt, allDay }])
  const [row] = ownDays.rows
  return {
    ownDays,
    shown: row === undefined ? event : { ...event, startAt: row.start, endAt: row.end },
  }
}

/**
 * Complete-toggle + edit (EventFormDialog → updateEvent) + delete (deleteEvent)
 * wiring for a one-off event. A fixed event is deleted only after the calendar's
 * own "This is a fixed event" question (`useFixedConfirm`), which stands in for
 * the plain delete confirm, so the person is asked once.
 */
export function useEventActions({
  event,
  tracked,
  use24h,
  shareDetailsByDefault,
  onCompleteSaved,
  onDeleted,
}: UseEventActionsArgs): UseEventActionsResult {
  const router = useRouter()
  const [editOpen, setEditOpen] = useState(false)
  // The row as the dialog opened over it: the fields show it, and a save sends
  // only what the person changed from it, so what was saved elsewhere since then
  // stands (#943). A stale `fixed: false` never lifts updateEvent's fixed guard.
  const [opened, setOpened] = useState(event)
  const { ownDays, shown } = ownDaysRow(opened)
  // What the person had typed when a save was refused over the time stored now.
  const [draft, setDraft] = useState<EventFormValues | null>(null)
  // True from that refusal until the dialog showing the draft has taken over.
  const reopeningRef = useRef(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isPending, startTransition] = useTransition()
  const catchUp = useCatchUp(startTransition)
  const fixedConfirm = useFixedConfirm()
  const returnFocus = useReturnFocus()
  // A tap may focus nothing: an unanswered delete then has no focus to keep.
  const tappedRef = useRef(false)
  const { myTemplates, saveEventAsTemplate } = useEventTemplates()

  const isComplete = event.status === 'completed'
  const completeLabel = isComplete ? 'Mark pending' : 'Mark complete'

  function handleComplete(): void {
    startTransition(async () => {
      const nextStatus: EventStatus = isComplete ? 'pending' : 'completed'
      const result = await updateEvent({ id: event.id, status: nextStatus }).catch(
        noticeUnconfirmed,
      )
      if (result === NOTICED) return
      if (result === UNCONFIRMED) return catchUp()
      if ('error' in result) {
        toast.error('Could not update event')
        return
      }
      onCompleteSaved?.(event, !isComplete)
      router.refresh()
    })
  }

  function handleEditSubmit(values: EventFormValues): void {
    const seed = { ...sharingSeed(opened), fixed: opened.fixed, details: opened.details }
    // Turning Fixed off and moving the event saves both in this ONE call, which
    // is what lets updateEvent's fixed guard accept the time change.
    const send = (time: TypedTime, timeSeen?: EventTime): ReturnType<typeof updateEvent> =>
      updateEvent({
        id: opened.id,
        ...changedFields(values, opened, seed),
        ...time,
        ...(timeSeen === undefined ? {} : { timeSeen }),
      })
    // No time while the event stays fixed as the dialog showed it (its time
    // read-only), nor while it reads as the opened row (#139); the new time otherwise.
    const time = editTimeFields(values, opened.fixed, {
      start: shown.startAt,
      end: shown.endAt,
      allDay: shown.allDay,
    })
    startTransition(async () => {
      const save =
        time.startAt === undefined
          ? send(time)
          : saveOnCurrentTime({
              values: time,
              opening: timeOf(shown),
              send: ownDays.saving(opened.id, send),
            })
      const result = await save.catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) return catchUp()
      const refused = timeRefusalOf(result)
      if (refused !== null) {
        // Nothing was written: the dialog shows the time stored now, and the
        // next try is measured from it.
        toast.error(timeRefusalText(refused.refusedTime, refused.reason, use24h ?? false))
        reopeningRef.current = true
        setOpened({ ...opened, ...ownDays.stored(opened.id, refused.refusedTime) })
        setDraft({ ...values, wallClockSlot: undefined, ...refused.shownTime })
        router.refresh()
        return
      }
      if ('error' in result) {
        toast.error(eventSaveRefusal(result.error))
        // Its time changed twice while it saved: show the row as it is now.
        if (currentTimeOf(result) !== null) router.refresh()
        return
      }
      setEditOpen(false)
      router.refresh()
    })
  }

  // The dialog that takes over a refused save's draft is new, and the one it
  // replaces must not hand focus back to the button behind them.
  function handleCloseAutoFocus(closing: Event): void {
    if (!reopeningRef.current) {
      returnFocus.onCloseAutoFocus(closing)
      return
    }
    reopeningRef.current = false
    closing.preventDefault()
  }

  function handleConfirmDelete(): void {
    startTransition(async () => {
      const result = await deleteEvent({ id: event.id }).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      // Thrown from here it would take the whole page, and focus with it.
      if (result === UNCONFIRMED) {
        if (!tappedRef.current) onDeleted?.(true)
        return catchUp()
      }
      if ('error' in result) {
        toast.error('Could not delete event')
        return
      }
      onDeleted?.()
      router.refresh()
    })
  }

  function openDelete(): void {
    // One delete at a time: a second request while one runs would repeat it.
    if (isPending) return
    // Ahead of both questions, the fixed one too.
    tappedRef.current = focusFell()
    if (!event.fixed) {
      returnFocus.remember()
      setDeleteOpen(true)
      return
    }
    // The question names the event by title; a row with no time has no span.
    const asked = {
      id: event.id,
      title: event.title,
      start: event.startAt ?? '',
      end: event.endAt ?? '',
      locked: true,
    }
    void fixedConfirm.confirm({ action: 'delete', events: [asked] }).then((ok) => {
      if (ok) handleConfirmDelete()
    })
  }

  const openedValues: Partial<EventFormValues> = {
    title: opened.title,
    startAt: shown.startAt ?? undefined,
    endAt: shown.endAt ?? undefined,
    allDay: shown.allDay,
    color: opened.color ?? undefined,
    ...sharingSeed(opened),
    location: opened.location ?? undefined,
    description: opened.description ?? undefined,
    fixed: opened.fixed,
    details: opened.details,
    tracked,
    remindMinutesBefore: opened.remindMinutesBefore,
  }

  const dialogs = (
    <>
      {editOpen && (
        <EventFormDialog
          // A draft shown over the time stored now starts its fields again.
          key={draft === null ? 'opened' : `${opened.startAt} ${opened.endAt} ${opened.allDay}`}
          open
          mode="edit"
          onOpenChange={setEditOpen}
          onCloseAutoFocus={handleCloseAutoFocus}
          onSubmit={handleEditSubmit}
          isPending={isPending}
          use24h={use24h}
          showRecurrence={false}
          shareDetailsByDefault={shareDetailsByDefault}
          myTemplates={myTemplates}
          onSaveAsTemplate={
            saveEventAsTemplate === undefined
              ? undefined
              : (name) => saveEventAsTemplate({ eventId: event.id, name })
          }
          imported={importNoteApplies(event.imported, event.startAt)}
          initialValues={{ ...openedValues, ...draft }}
          baselineValues={openedValues}
          openedUnsaved={draft !== null}
        />
      )}
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={DELETE_EVENT_TITLE}
        description={DELETE_EVENT_DESCRIPTION}
        onConfirm={handleConfirmDelete}
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
      />
      {fixedConfirm.dialog}
    </>
  )

  return {
    isPending,
    isComplete,
    completeLabel,
    handleComplete,
    openEdit: () => {
      returnFocus.remember()
      setOpened(event)
      // A save answered after its dialog closed leaves these set.
      setDraft(null)
      reopeningRef.current = false
      setEditOpen(true)
    },
    openDelete,
    dialogs,
  }
}

// ── Series rows ───────────────────────────────────────────────────────────────

const DELETE_SERIES_TITLE = 'Delete this series?'
// A series with a blank title, as an untitled event is named.
const UNNAMED_SERIES = '(No title)'
const DELETE_SERIES_DESCRIPTION = 'Past and completed events are always kept.'
const DELETE_SERIES_FIXED_LINE = 'This series is fixed.'
const SERIES_REQUIRES_RECURRENCE_MESSAGE = 'A series must repeat — choose a repeat option'

const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000
/** Convert a 0-based `Date#getMonth()`-style index to a 1-based calendar month. */
const MONTH_OFFSET = 1
// A fixed LEAP year used as the anchor-date reference for monthly-day-of-month
// and yearly rules — guarantees a Feb 29 rule (and any 1-31 dayOfMonth value,
// combined with the January special-case below) never silently rolls into the
// next month/year via JS `Date` auto-normalization.
const ANCHOR_REFERENCE_YEAR = 2024
// January always has 31 days — a safe reference month for monthly
// day-of-month anchors, which range 1-31 with no associated month.
const SAFE_DAY_ANCHOR_MONTH_INDEX = 0
const END_OF_DAY_HOUR = 23
const END_OF_DAY_MINUTE = 59
const END_OF_DAY_SECOND = 59
const END_OF_DAY_MS = 999
/** An all-day series' stored length: local 00:00 to 23:59. */
const ALL_DAY_DURATION_MIN = END_OF_DAY_HOUR * MINUTES_PER_HOUR + END_OF_DAY_MINUTE

/** Serialized series row consumed by the edit/delete controls. */
export interface SeriesActionsRow {
  readonly id: string
  readonly title: string
  readonly description: string | null
  readonly location: string | null
  readonly color: string | null
  /** Who can see this series' occurrences when they surface on someone else's profile view. */
  readonly visibility: Visibility
  /** Fill fields like visibility (cybond-specs#8); seed the dialog's Shared toggles. */
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  /** Tracked = a habit. A fill field: applies to occurrences generated after the edit. */
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  /** Fixed (cybond-specs#9). A fill field: applies to occurrences generated after the edit. */
  readonly fixed: boolean
  readonly freq: SeriesFreq
  readonly weekdays: readonly number[] | null
  readonly dayOfMonth: number | null
  readonly nthOrdinal: number | null
  readonly nthWeekday: number | null
  readonly month: number | null
  readonly startMinutes: number
  readonly durationMin: number
  /** ISO instant, or null for no end date. */
  readonly until: string | null
  /** A fill field: an edit applies to occurrences generated afterwards only. */
  readonly details: readonly DetailBlock[]
  /**
   * Reminder lead time (cybond-specs#5). A fill field, and like `fixed` a
   * change also reaches the series' upcoming pending events.
   */
  readonly remindMinutesBefore: RemindMinutesBefore | null
  /** An imported series (#444): a Google change rewrites it while it is not fixed. */
  readonly imported: boolean
  /** "Uses gear" (#758): the series gets its own section in My gear on /me. */
  readonly usesGear: boolean
  /** Per-weekday title, start and length (cybond-specs#46): the dialog's "Per day". */
  readonly dayVariants: readonly DayVariant[]
  /** The extra times a day beside its own (cybond-specs#58): the dialog's "Times a day". */
  readonly slots: readonly SeriesSlot[]
  /** ISO instant of the row's last write: tells a row older than this tab's save. */
  readonly updatedAt: string
}

export interface UseSeriesActionsArgs {
  readonly series: SeriesActionsRow
  /** Display series times as 24-hour in the edit dialog. */
  readonly use24h?: boolean
  /** Auto-open the edit dialog on mount — the `/events?edit=<seriesId>` deep link. */
  readonly initialEditOpen?: boolean
  /**
   * Called when the edit dialog closes (dismissed or saved) — the deep link drops `?edit=` (#617).
   * It may be called more than once (e.g. dismissed while a save is pending, then the save
   * succeeds); callers guard against repeats.
   */
  readonly onEditClosed?: () => void
  /** Account default for the Shared flag of blocks added in the edit dialog. */
  readonly shareDetailsByDefault?: boolean
  /**
   * Called once the series is deleted, before the list is read again; `unanswered`
   * when it may or may not have been.
   */
  readonly onDeleted?: (unanswered?: boolean) => void
}

export interface UseSeriesActionsResult {
  readonly isPending: boolean
  readonly openEdit: () => void
  readonly openDelete: () => void
  /** Delete was pressed and its question is still waiting for the count of added events. */
  readonly isCheckingDelete: boolean
  readonly dialogs: React.ReactNode
}

/** Local `YYYY-MM-DD` string from a `Date`'s local getters (never `toISOString`). */
function toLocalDateString(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + MONTH_OFFSET).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Parses a `YYYY-MM-DD` string into a local end-of-day `Date` (`until` is inclusive). */
function untilStringToDate(until: string | null | undefined): Date | null {
  if (!until) return null
  const [year, month, day] = until.split('-').map(Number)
  return new Date(
    year!,
    month! - MONTH_OFFSET,
    day!,
    END_OF_DAY_HOUR,
    END_OF_DAY_MINUTE,
    END_OF_DAY_SECOND,
    END_OF_DAY_MS,
  )
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

interface SeriesAnchor {
  readonly startAt: string
  readonly endAt: string
}

/** What the edit dialog is seeded with when it opens: the anchor and the Repeat. */
interface SeriesSeed extends SeriesAnchor {
  readonly recurrence: EventFormRecurrence
}

/**
 * Builds a representative `startAt`/`endAt` pair for seeding the (byte-shared)
 * `EventFormDialog` from a series rule. The dialog derives monthly-day-mode
 * `dayOfMonth` and yearly `month`/`dayOfMonth` from this anchor's LOCAL
 * calendar day at submit time (it has no separate state for them) — so the
 * anchor's day/month must reproduce the series' rule exactly, and on a fixed
 * reference year/month that can never JS-`Date`-rollover a valid 1-31 day
 * into the next month (weekly/daily/monthly-nth rules don't depend on the
 * anchor's day, so "now" is used there for a natural-feeling default).
 */
function buildSeriesAnchor(series: SeriesActionsRow): SeriesAnchor {
  const hours = Math.floor(series.startMinutes / MINUTES_PER_HOUR)
  const minutes = series.startMinutes % MINUTES_PER_HOUR
  const now = new Date()

  let year = now.getFullYear()
  let month = now.getMonth()
  let day = now.getDate()

  if (series.freq === 'yearly') {
    year = ANCHOR_REFERENCE_YEAR
    month = (series.month ?? MONTH_OFFSET) - MONTH_OFFSET
    day = Math.min(series.dayOfMonth ?? 1, daysInMonth(year, month))
  } else if (series.freq === 'monthly' && series.nthOrdinal === null) {
    year = ANCHOR_REFERENCE_YEAR
    month = SAFE_DAY_ANCHOR_MONTH_INDEX
    day = Math.min(series.dayOfMonth ?? 1, daysInMonth(year, month))
  }

  // Start and end resolve as generation resolves a slot (#589): the start
  // through `wallClockToUtc` (a start in a spring-forward's skipped hour lands
  // at the gap's end), the end `durationMin` wall-clock minutes after the later
  // of the asked wall clock and where the start landed (`slotEnd`, #584), so the
  // dialog seeds the end generation produces.
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const start = wallClockToUtc(timeZone, year, month, day, hours, minutes, 0, 0)
  const end = slotEnd(timeZone, { year, month, day }, hours, minutes, series.durationMin, start)
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}

function localMinutesOfDay(date: Date): number {
  return date.getHours() * MINUTES_PER_HOUR + date.getMinutes()
}

function sortedDays(days: readonly number[] | undefined): string {
  return [...(days ?? [])].sort((a, b) => a - b).join()
}

/** Whether the dialog's Repeat pattern (all but its end) reads as seeded: absent fields are unset. */
function samePattern(a: EventFormRecurrence, b: EventFormRecurrence): boolean {
  return (
    a.freq === b.freq &&
    sortedDays(a.weekdays) === sortedDays(b.weekdays) &&
    a.dayOfMonth === b.dayOfMonth &&
    a.nthOrdinal === b.nthOrdinal &&
    a.nthWeekday === b.nthWeekday &&
    a.month === b.month
  )
}

/** Maps a series row to the dialog's `EventFormRecurrence` seed shape. */
function buildSeriesRecurrence(series: SeriesActionsRow): EventFormRecurrence {
  const isMonthlyDayMode = series.freq === 'monthly' && series.nthOrdinal === null
  const isMonthlyNthMode = series.freq === 'monthly' && series.nthOrdinal !== null
  return {
    freq: series.freq,
    weekdays: series.freq === 'weekly' ? (series.weekdays ?? undefined) : undefined,
    dayOfMonth:
      series.freq === 'yearly' || isMonthlyDayMode ? (series.dayOfMonth ?? undefined) : undefined,
    nthOrdinal: isMonthlyNthMode ? series.nthOrdinal : undefined,
    nthWeekday: isMonthlyNthMode ? (series.nthWeekday ?? undefined) : undefined,
    month: series.freq === 'yearly' ? (series.month ?? undefined) : undefined,
    until: series.until ? toLocalDateString(new Date(series.until)) : null,
  }
}

function buildSeriesSeed(series: SeriesActionsRow): SeriesSeed {
  return { ...buildSeriesAnchor(series), recurrence: buildSeriesRecurrence(series) }
}

/** What the edit dialog shows for a series row, with `seed` its anchor and Repeat. */
function seriesFormValues(row: SeriesActionsRow, seed: SeriesSeed): Partial<EventFormValues> {
  return {
    ...seriesFlags(row),
    title: row.title,
    ...seed,
    allDay: false,
    color: row.color ?? undefined,
    ...sharingSeed(row),
    location: row.location ?? undefined,
    description: row.description ?? undefined,
    details: row.details,
    remindMinutesBefore: row.remindMinutesBefore,
    usesGear: row.usesGear,
    dayVariants: row.dayVariants,
    slots: row.slots,
  }
}

/** A save refused as changed, until the page has the latest row. */
interface RefusedSeriesSave {
  /** `latest` with what the person changed put over it. */
  readonly onto: (latest: SeriesActionsRow) => SeriesActionsRow
  readonly allDay: boolean
}

interface SeriesSave {
  readonly input: Readonly<Record<string, unknown>>
  readonly refusal: RefusedSeriesSave
}

interface AddedEventsChoiceProps {
  readonly added: AddedAtDeleteCount
  readonly choice: AddedAtDelete
  readonly onChoice: (choice: AddedAtDelete) => void
  /** The id of the line counting them. */
  readonly labelledBy: string
}

/**
 * What to do with the events added to the series (cybond-specs#46): kept
 * unless the person says otherwise, with the ones no choice deletes named.
 */
function AddedEventsChoice({
  added,
  choice,
  onChoice,
  labelledBy,
}: AddedEventsChoiceProps): React.JSX.Element {
  const id = React.useId()
  const one = added.count === 1
  const keptLine = addedKeptLine(added.kept)
  return (
    <div className="space-y-1 text-sm wrap-anywhere">
      {added.deletable === 0 ? (
        <p>{one ? 'It stays in your events.' : 'They stay in your events.'}</p>
      ) : (
        <>
          <RadioGroup
            aria-labelledby={labelledBy}
            className="gap-0"
            value={choice}
            onValueChange={(value) => onChoice(value === 'delete' ? 'delete' : 'keep')}
          >
            <div className="flex items-center gap-3">
              <RadioGroupItem id={`${id}-keep`} value="keep" />
              <Label htmlFor={`${id}-keep`} className="flex min-h-11 flex-1 items-center">
                {one ? 'Keep the added event' : 'Keep the added events'}
              </Label>
            </div>
            <div className="flex items-center gap-3">
              <RadioGroupItem id={`${id}-delete`} value="delete" />
              <Label htmlFor={`${id}-delete`} className="flex min-h-11 flex-1 items-center">
                {one ? 'Delete the added event too' : 'Delete the added events too'}
              </Label>
            </div>
          </RadioGroup>
          {keptLine !== null && (
            <p className="text-muted-foreground">
              {`${keptLine} Fixed, past, done and checked-in events are always kept.`}
            </p>
          )}
        </>
      )}
    </div>
  )
}

interface ConfirmDeleteSeriesDialogProps {
  /** The series asked about, by its title. */
  readonly name: string
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onKeep: () => void
  readonly onDeleteFuture: () => void
  readonly fixed: boolean
  /** Upcoming occurrences fixed on their own, which neither choice deletes (#285). */
  readonly keptFixedCount: number
  readonly added: AddedAtDeleteCount
  readonly addedChoice: AddedAtDelete
  readonly onAddedChoice: (choice: AddedAtDelete) => void
  /** Returns focus to the button that opened it (the dialog has no Trigger). */
  readonly onCloseAutoFocus: (event: Event) => void
}

/**
 * Series delete confirm — offers both `deleteSeries` modes side by side. This
 * dialog is also the say-so a FIXED series needs: it adds one line saying so,
 * inside the description so a screen reader hears it, and asks nothing more.
 * When the series has upcoming occurrences fixed on their own it also says how
 * many are kept (#285), true of either choice. It opens once the added-event
 * count is in, so the lines are part of the description it is read out with; a
 * kept count still on its way fills the status region in.
 * With events added to the series it asks about those apart, and its two
 * buttons then say they are about the series' own.
 */
function ConfirmDeleteSeriesDialog({
  open,
  onOpenChange,
  onKeep,
  onDeleteFuture,
  name,
  fixed,
  keptFixedCount,
  added,
  addedChoice,
  onAddedChoice,
  onCloseAutoFocus,
}: ConfirmDeleteSeriesDialogProps): React.JSX.Element {
  const keptLine = keptFixedLine(keptFixedCount)
  const hasAdded = added.count > 0
  const addedId = React.useId()
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{DELETE_SERIES_TITLE}</AlertDialogTitle>
          <AlertDialogDescription>
            {/* Which series: two lines at most, however long its title. */}
            <span className="text-foreground line-clamp-2 font-medium wrap-anywhere">
              {name}
            </span>{' '}
            {fixed && (
              <>
                <span className="text-foreground block font-medium">
                  {DELETE_SERIES_FIXED_LINE}
                </span>{' '}
              </>
            )}
            {DELETE_SERIES_DESCRIPTION}
            <span role="status" className="block">
              {keptLine !== null && <span>{keptLine}</span>}
              {hasAdded && (
                <span id={addedId} className="text-foreground block pt-2 font-medium">
                  {addedCountLine(added.count)}
                </span>
              )}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {hasAdded && (
          <AddedEventsChoice
            added={added}
            choice={addedChoice}
            onChoice={onAddedChoice}
            labelledBy={addedId}
          />
        )}
        <AlertDialogFooter className="max-sm:gap-2">
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {/* One red button: the one that deletes the events too. */}
          {/* The action's own red text stays unless a text color replaces it. */}
          <AlertDialogAction
            className={cn(buttonVariants({ variant: 'outline' }), 'text-foreground')}
            onClick={onKeep}
          >
            {hasAdded ? 'Keep its events' : 'Keep events'}
          </AlertDialogAction>
          <AlertDialogAction onClick={onDeleteFuture}>
            {hasAdded ? 'Delete its future events' : 'Delete future events too'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** Whether the server refused two times of a series that start together. */
function refusedSlotClash(error: unknown): boolean {
  const fieldErrors = (error as { readonly fieldErrors?: { readonly slots?: unknown } } | null)
    ?.fieldErrors
  return Array.isArray(fieldErrors?.slots) && fieldErrors.slots.includes(SERIES_SLOT_CLASH_ERROR)
}

/** Whether the server refused a save because the series changed since the dialog opened. */
function refusedAsChanged(error: unknown): error is string {
  return error === SERIES_TIMES_CHANGED || error === SERIES_CHANGED
}

/** The toast for a refused event save. */
function eventSaveRefusal(error: unknown): string {
  if (error === NOT_FOUND) return EVENT_GONE
  return refusedTitle(error) ? TITLE_TOO_LONG : 'Could not save event'
}

/** The toast for a refused series save. */
function seriesSaveRefusal(error: unknown): string {
  // A rule change (a Per day start or length included) on a fixed series.
  if (error === SERIES_FIXED) return SERIES_FIXED
  // Extra times (cybond-specs#58): a series from Google, or two that start together.
  if (error === SERIES_SLOTS_IMPORTED) return SERIES_SLOTS_IMPORTED
  // A Fixed session keeps a time another session would go without.
  if (isFixedSessionInTheWay(error)) return error
  if (refusedAsChanged(error)) return error
  if (error === NOT_FOUND) return SERIES_GONE
  if (refusedSlotClash(error)) return SERIES_SLOT_CLASH_ERROR
  // Nothing was written, and saving again is the fix.
  if (error === OCCURRENCES_UPDATE_ERROR) return OCCURRENCES_UPDATE_ERROR
  return refusedTitle(error) ? TITLE_TOO_LONG : 'Could not save series'
}

// What drops a delete question that has not opened yet. `click` too: a screen
// reader can press a button with no pointer or key event before it.
const DROPS_WAITING_QUESTION = ['pointerdown', 'keydown', 'click'] as const

/**
 * While a question is `waiting` to open, any other press or key on the page
 * drops it, so it never opens over what that input opened. The input itself
 * still does its own thing.
 */
function useDropWhileWaiting(waiting: boolean, drop: () => void): void {
  useEffect(() => {
    if (!waiting) return
    for (const type of DROPS_WAITING_QUESTION) document.addEventListener(type, drop, true)
    return () => {
      for (const type of DROPS_WAITING_QUESTION) document.removeEventListener(type, drop, true)
    }
  }, [waiting, drop])
}

/** Edit (EventFormDialog → updateSeries) + delete (deleteSeries, both modes) wiring for a series row. */
export function useSeriesActions({
  series,
  use24h,
  initialEditOpen,
  onEditClosed,
  shareDetailsByDefault,
  onDeleted,
}: UseSeriesActionsArgs): UseSeriesActionsResult {
  const router = useRouter()
  const [editOpen, setEditOpenState] = useState(initialEditOpen ?? false)
  // The time and Repeat the dialog is seeded with, taken when it opens: its
  // fields hold them from then on, so a save is compared with them, never with
  // a seed built on a later day (#436) or from a row refreshed since (#927).
  const [seed, setSeed] = useState(() => buildSeriesSeed(series))
  // The row as the dialog opened over it, taken with the seed: a save sends only
  // what the person changed from it, so what was saved elsewhere since stands
  // (#423, #932, #933), and names the time and extra times it was typed over.
  const [opened, setOpened] = useState(series)
  // What was typed, over the latest row, once a save was refused as changed.
  const [refused, setRefused] = useState<RefusedSeriesSave | null>(null)
  const [draft, setDraft] = useState<Partial<EventFormValues> | null>(null)
  // True from the draft's dialog taking over until the one it replaced closed.
  const reopeningRef = useRef(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isPending, startTransition] = useTransition()
  const catchUp = useCatchUp(startTransition)
  const returnFocus = useReturnFocus()
  // A tap may focus nothing: an unanswered delete then has no focus to keep.
  const tappedRef = useRef(false)
  const editedPlans = useEditedPlansConfirm(use24h)
  // Asked each time either dialog opens; zero until the answer lands (#285).
  const keptFixedCount = useKeptFixedCount(
    series.id,
    editOpen || deleteOpen,
    deleteOpen ? 'delete' : 'edit',
  )
  // The events added to it: told and asked about, and kept unless chosen.
  // The question opens once it is counted, so nothing in it moves.
  const added = useAddedCount(series.id, deleteOpen)
  const [addedChoice, setAddedChoice] = useState<AddedAtDelete>('keep')
  const isCheckingDelete = deleteOpen && added === null
  const dropDelete = useCallback(() => setDeleteOpen(false), [])
  useDropWhileWaiting(isCheckingDelete, dropDelete)

  // Closing drops what a refused save left, so none of it reaches a later open.
  function setEditOpen(open: boolean): void {
    setEditOpenState(open)
    if (open) return
    setRefused(null)
    setDraft(null)
    reopeningRef.current = false
    onEditClosed?.()
  }

  /** Starts the dialog's comparisons from `row`. */
  function openOn(row: SeriesActionsRow): void {
    setSeed(buildSeriesSeed(row))
    setOpened(row)
  }

  // The page has the row a save was refused over: the form starts again on it.
  if (refused !== null && series.updatedAt !== opened.updatedAt) {
    const latest = withSavedRule(series)
    const typed = refused.onto(latest)
    openOn(latest)
    setDraft({ ...seriesFormValues(typed, buildSeriesSeed(typed)), allDay: refused.allDay })
    setRefused(null)
  }

  useLayoutEffect(() => {
    if (draft !== null) reopeningRef.current = true
  }, [draft])

  // The dialog replaced by the draft's must not hand focus back behind them.
  function handleCloseAutoFocus(closing: Event): void {
    if (!reopeningRef.current) {
      returnFocus.onCloseAutoFocus(closing)
      return
    }
    reopeningRef.current = false
    closing.preventDefault()
  }

  function handleEditSubmit(values: EventFormValues): void {
    const recurrence = values.recurrence
    if (!recurrence) {
      toast.error(SERIES_REQUIRES_RECURRENCE_MESSAGE)
      return
    }
    const { input, refusal } = seriesSaveOf(values, recurrence)
    editedPlans.remember()
    saveSeries(input, refusal)
  }

  // Told by the form while a refused save waits for the latest row: what is
  // typed meanwhile is put over that row too.
  function handleRefusedFields(values: EventFormValues): void {
    setRefused(seriesSaveOf(values, values.recurrence ?? seed.recurrence).refusal)
  }

  /** What saving `values` sends, and the same changes to put over a later row. */
  function seriesSaveOf(
    values: EventFormValues,
    recurrence: NonNullable<EventFormValues['recurrence']>,
  ): SeriesSave {
    // The dialog blocks submit without a date, so `startAt` is always set here.
    const start = new Date(values.startAt!)
    const end = values.endAt ? new Date(values.endAt) : start
    // The time as typed, on the local clock (#393): a time typed in a
    // spring-forward gap does not read back from its instant (02:30–03:00 reads
    // 03:30–03:00), so the dialog's typed slot wins (#609; the create path's
    // `toSeriesSubmitInput` stores it too, #616).
    // An all-day value is the whole local day, 00:00–23:59, whatever the day's
    // instants read: local midnight does not exist on a spring-forward-at-midnight
    // day, and its start instant reads 01:00 (#619).
    const shownStartMinutes = values.allDay
      ? 0
      : (values.wallClockSlot?.startMinutes ?? localMinutesOfDay(start))
    const wallMinutes = values.allDay
      ? ALL_DAY_DURATION_MIN
      : (values.wallClockSlot?.durationMin ??
        localWallClockMinutes(start.toISOString(), end.toISOString()))
    // A save that left the time as seeded sends no time, so the rule keeps its
    // own start and length: on a DST change day the seed is shown up to an hour
    // off wherever it meets the skipped hour, and reading it back would rewrite the rule.
    const timeUntouched =
      shownStartMinutes === localMinutesOfDay(new Date(seed.startAt)) &&
      wallMinutes === localWallClockMinutes(seed.startAt, seed.endAt)
    // Only the parts of the rule the person changed are sent: the pattern
    // (freq and its days), the time (start with length) and the end, each
    // compared with the seed. updateSeries merges them over the rule as stored,
    // so a rule changed elsewhere since the dialog opened (an "All in series"
    // move, an "Every <Weekday>" edit) keeps every part this save left alone
    // (#927, #930). While a fixed series STAYS fixed its Repeat and time are
    // read-only, so no rule is sent (updateSeries refuses a rule change on a
    // fixed series) — and nothing is lost: switching Fixed back on in the
    // dialog restores the seeded rule and time. Turning Fixed off sends the
    // changed parts with fixed:false in this one call (cybond-specs#9).
    const readOnly = series.fixed && values.fixed === true
    const repeat =
      readOnly || samePattern(recurrence, seed.recurrence)
        ? null
        : {
            freq: recurrence.freq,
            weekdays: recurrence.weekdays,
            dayOfMonth: recurrence.dayOfMonth,
            nthOrdinal: recurrence.nthOrdinal,
            nthWeekday: recurrence.nthWeekday,
            month: recurrence.month,
          }
    // An end in a fall-back's repeated hour can read at or before its start;
    // that keeps the real length.
    const typedTime =
      readOnly || timeUntouched
        ? null
        : {
            startMinutes: shownStartMinutes,
            durationMin: Math.round(
              wallMinutes > 0 ? wallMinutes : (end.getTime() - start.getTime()) / MS_PER_MINUTE,
            ),
          }
    const time =
      typedTime === null
        ? {}
        : {
            ...typedTime,
            // The time it was typed over: refused if that changed elsewhere since.
            expectedTime: { startMinutes: opened.startMinutes, durationMin: opened.durationMin },
          }
    const ending =
      readOnly || (recurrence.until ?? null) === (seed.recurrence.until ?? null)
        ? {}
        : { until: untilStringToDate(recurrence.until) }
    const rule = { ...repeat, ...time, ...ending }
    const dayVariants =
      values.dayVariants === undefined
        ? []
        : changedDayVariants(values.dayVariants, opened.dayVariants)
    const fields = {
      ...changedText(values, opened),
      ...changedSharing(values, sharingSeed(opened)),
      ...changedSeriesFlags(values, seriesFlags(opened), shownWeeklyTarget(opened)),
      // Present only when the switch changed: a switch-only save touches no occurrence.
      ...(values.usesGear !== undefined ? { usesGear: values.usesGear } : {}),
    }

    // The same changes over a later row, should this save be refused as changed.
    const typed: TypedSeries = {
      fields,
      repeat,
      clocks: typedTime,
      ...('until' in ending ? { until: ending.until } : {}),
      details: values.details,
      slots: values.slots,
      dayVariants: values.dayVariants,
    }

    return {
      input: {
        id: series.id,
        ...fields,
        ...rule,
        // Present only when the dialog's list changed; absent leaves it stored.
        ...changedDetails(values.details, opened.details),
        // The weekdays "Per day" changed alone: absent keeps the stored list.
        ...(dayVariants.length > 0 ? { dayVariants } : {}),
        ...(values.slots !== undefined ? { slots: values.slots, expectedSlots: opened.slots } : {}),
        ...variantsSharedChanged(dayVariants, opened.dayVariants, opened.details),
        ...(values.upcomingSharing && { upcomingSharing: values.upcomingSharing }),
      },
      refusal: {
        onto: (latest) => typedOverSeries({ seeded: opened, latest, typed }),
        allDay: values.allDay ?? false,
      },
    }
  }

  // A save that would remove sessions with an edited plan writes nothing and
  // names them (#1152): the dialog stays open behind the question, and a yes
  // sends the same save with their ids.
  function saveSeries(
    input: Readonly<Record<string, unknown>>,
    typed: RefusedSeriesSave,
    replaceEditedPlans?: readonly string[],
  ): void {
    startTransition(async () => {
      const sent = replaceEditedPlans ? { ...input, replaceEditedPlans } : input
      const result = await updateSeries(sent).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) return catchUp()
      if ('error' in result) {
        const sessions = editedPlansOf(result)
        if (sessions !== null) {
          void editedPlans.confirm(sessions).then((ok) => {
            if (ok)
              saveSeries(
                input,
                typed,
                sessions.map(({ id }) => id),
              )
          })
          return
        }
        toast.error(seriesSaveRefusal(result.error))
        // The dialog's seeds are from before the change: it stays open with what
        // was typed, and starts again on the latest row once the page has it.
        if (refusedAsChanged(result.error)) {
          setRefused(typed)
          router.refresh()
        }
        return
      }
      rememberSavedRule(result.data)
      setEditOpen(false)
      router.refresh()
    })
  }

  function handleConfirmDelete(mode: 'keep' | 'deleteFuture'): void {
    startTransition(async () => {
      const result = await deleteSeries({
        id: series.id,
        mode,
        ...(addedChoice === 'delete' ? { added: addedChoice } : {}),
      }).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        if (!tappedRef.current) onDeleted?.(true)
        return catchUp()
      }
      if ('error' in result) {
        // A write that threw deleted nothing (#494): say so, and to try again.
        toast.error(
          result.error === SERIES_DELETE_FAILED ? SERIES_DELETE_FAILED : 'Could not delete series',
        )
        return
      }
      onDeleted?.()
      router.refresh()
    })
  }

  const dialogs = (
    <>
      {editOpen && (
        <EventFormDialog
          // A draft shown over a later row starts its fields again.
          key={draft === null ? 'opened' : opened.updatedAt}
          open
          mode="edit"
          editsSeries
          seriesId={series.id}
          onOpenChange={setEditOpen}
          onCloseAutoFocus={handleCloseAutoFocus}
          onSubmit={handleEditSubmit}
          onFieldsChange={refused === null ? undefined : handleRefusedFields}
          isPending={isPending}
          use24h={use24h}
          showTracking
          showUsesGear
          shareDetailsByDefault={shareDetailsByDefault}
          keptFixedCount={keptFixedCount}
          imported={series.imported}
          initialValues={{ ...seriesFormValues(opened, seed), ...draft }}
          baselineValues={seriesFormValues(opened, seed)}
          openedUnsaved={draft !== null}
        />
      )}
      {editedPlans.dialog}
      <ConfirmDeleteSeriesDialog
        open={deleteOpen && added !== null}
        onOpenChange={setDeleteOpen}
        onKeep={() => handleConfirmDelete('keep')}
        onDeleteFuture={() => handleConfirmDelete('deleteFuture')}
        name={series.title.trim() || UNNAMED_SERIES}
        fixed={series.fixed}
        keptFixedCount={keptFixedCount}
        added={added ?? NONE_ADDED}
        addedChoice={addedChoice}
        onAddedChoice={setAddedChoice}
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
      />
    </>
  )

  return {
    isPending,
    isCheckingDelete,
    openEdit: () => {
      // A delete question still waiting is dropped: it must not open over the editor.
      dropDelete()
      returnFocus.remember()
      openOn(withSavedRule(series))
      // A save answered after its dialog closed leaves these set.
      setRefused(null)
      setDraft(null)
      reopeningRef.current = false
      setEditOpen(true)
    },
    openDelete: () => {
      // One delete at a time: a second request while one runs would repeat it.
      if (isPending) return
      tappedRef.current = focusFell()
      returnFocus.remember()
      setAddedChoice('keep')
      setDeleteOpen(true)
    },
    dialogs,
  }
}
