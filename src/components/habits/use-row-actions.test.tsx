import * as React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { describe, expect, it, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from './use-row-actions'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'
import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import { SERIES_FIXED } from '@/lib/fixed-refusals'
import {
  SERIES_CHANGED,
  SERIES_SLOTS_IMPORTED,
  SERIES_TIMES_CHANGED,
  fixedSessionInTheWay,
} from '@/lib/refusals'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { SERIES_DELETE_FAILED } from '@/lib/schemas/event-bulk'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import type { EventTime } from '@/lib/time-changed'

const refreshMock = vi.fn()
const updateEventMock = vi.fn().mockResolvedValue({ data: {} })
const deleteEventMock = vi.fn().mockResolvedValue({ data: { success: true } })
const updateSeriesMock = vi.fn().mockResolvedValue({ data: {} })
const deleteSeriesMock = vi.fn().mockResolvedValue({ data: { success: true } })
const toastErrorMock = vi.fn()

// Pin TZ so series anchor-date derivation (local getters) is deterministic.
const ORIGINAL_TZ = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'America/New_York'
})
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))

const STALE = (): UnrecognizedActionError => new UnrecognizedActionError('Server Action not found')

vi.mock('@/server/actions/events', () => ({
  updateEvent: (input: unknown) => updateEventMock(input),
  deleteEvent: (input: unknown) => deleteEventMock(input),
}))

// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: (input: unknown) => updateSeriesMock(input),
  deleteSeries: (input: unknown) => deleteSeriesMock(input),
  // Asked when a series dialog opens (#285); nothing is kept in these cases.
  countKeptFixedOccurrences: () => Promise.resolve({ data: { count: 0 } }),
}))

interface MockRecurrence {
  readonly freq: string
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
  readonly nthOrdinal?: number
  readonly nthWeekday?: number
  readonly month?: number
  readonly until?: string | null
}

interface MockEventValues {
  readonly title: string
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
  readonly visibility?: string
  readonly recurrence?: MockRecurrence | null
  readonly tracked?: boolean
  readonly weeklyTarget?: number | null
  readonly fixed?: boolean
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly details?: readonly unknown[]
  readonly remindMinutesBefore?: number | null
  readonly usesGear?: boolean
  readonly dayVariants?: readonly unknown[]
  readonly slots?: readonly unknown[]
  readonly wallClockSlot?: { readonly startMinutes: number; readonly durationMin: number }
}

// cybond-specs#46: a series' per-weekday fields, as stored and as edited under "Per day".
const STORED_VARIANTS: readonly DayVariant[] = [{ weekday: 1, title: 'Legs', durationMin: 45 }]
const EDITED_VARIANTS: readonly DayVariant[] = [{ weekday: 1, title: 'Hills', durationMin: 45 }]

// cybond-specs#58: a series' extra times a day, as stored and as edited in the dialog.
const STORED_SLOTS: readonly SeriesSlot[] = [{ slot: 1, startMinutes: 1080, durationMin: 45 }]
const EDITED_SLOTS: readonly SeriesSlot[] = [{ slot: 1, startMinutes: 1140, durationMin: 45 }]

const EVENT_DETAILS: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Bring ID', shared: false },
]
const SERIES_DETAILS: readonly DetailBlock[] = [
  {
    id: 'c1',
    kind: 'checklist',
    label: 'Pack',
    items: [{ id: 'i1', text: 'Mat', done: false }],
    shared: false,
  },
]

const EVENT_SUBMIT: MockEventValues = {
  title: 'Edited event',
  startAt: '2026-07-02T09:30:00.000Z',
  endAt: '2026-07-02T10:30:00.000Z',
  allDay: false,
  color: 'blue',
  location: 'Office',
  description: 'notes',
  visibility: 'public',
  tracked: true,
  weeklyTarget: 2,
  locationVisible: false,
  descriptionVisible: true,
  details: [{ id: 'n2', kind: 'note', text: 'Edited note', shared: false }],
  remindMinutesBefore: 10,
}

// cybond-specs#9: the user turned Fixed off AND moved the event in one save.
const EVENT_SUBMIT_UNFIXED_MOVED: MockEventValues = {
  title: 'Dentist',
  startAt: '2026-07-02T11:00:00.000Z',
  endAt: '2026-07-02T12:00:00.000Z',
  allDay: false,
  fixed: false,
}

const SERIES_SUBMIT_FIXED: MockEventValues = {
  title: 'Work',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: '2026-07-06T21:00:00.000Z',
  recurrence: { freq: 'weekly', weekdays: [1, 2, 3, 4, 5] },
  fixed: true,
}

// cybond-specs#9: Fixed turned off on a fixed series, saved with its rule.
const SERIES_SUBMIT_UNFIXED: MockEventValues = {
  title: 'Work',
  startAt: '2026-07-06T14:00:00.000Z',
  endAt: '2026-07-06T22:00:00.000Z',
  recurrence: { freq: 'weekly', weekdays: [1, 2] },
  fixed: false,
}

// Minimal edit (all optional fields omitted) → exercises the ?? null fallbacks.
const EVENT_SUBMIT_MIN: MockEventValues = { title: 'Minimal event' }

// Tracking switched off with no target key at all → the target clears to null.
const SERIES_SUBMIT_UNTRACKED: MockEventValues = {
  title: 'Untracked',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: '2026-07-06T13:30:00.000Z',
  recurrence: { freq: 'daily' },
  tracked: false,
}

// 2026-07-06T13:00:00Z is 9:00 AM America/New_York (EDT, UTC-4 in July).
const SERIES_SUBMIT_WEEKLY: MockEventValues = {
  title: 'Edited stretch',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: '2026-07-06T13:30:00.000Z',
  allDay: false,
  color: 'blue',
  location: 'Home',
  description: 'daily notes',
  visibility: 'busy',
  locationVisible: true,
  descriptionVisible: true,
  recurrence: { freq: 'weekly', weekdays: [1, 3, 5], until: '2026-12-31' },
  tracked: true,
  weeklyTarget: 3,
  details: [
    { id: 'l1', kind: 'link', label: 'Video', url: 'https://v.example.com', shared: false },
  ],
  remindMinutesBefore: 0,
}

const SERIES_SUBMIT_DAILY_NO_UNTIL: MockEventValues = {
  title: 'Edited daily stretch',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: '2026-07-06T13:15:00.000Z',
  recurrence: { freq: 'daily' },
}

// No recurrence at all (the dialog's "Does not repeat" option) — the hook
// must guard against submitting a series edit with no rule.
const SERIES_SUBMIT_NO_RECURRENCE: MockEventValues = {
  title: 'No repeat',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: '2026-07-06T13:30:00.000Z',
}

// No endAt (defensive fallback path — the dialog always emits both in
// practice, but the hook must not crash if it doesn't).
const SERIES_SUBMIT_NO_END: MockEventValues = {
  title: 'No end',
  startAt: '2026-07-06T13:00:00.000Z',
  endAt: null,
  recurrence: { freq: 'daily' },
}

// #393: the first 01:30 (EDT) to the second 01:15 (EST) on the New York
// fall-back night: 45 real minutes, −15 on the wall clock.
const SERIES_SUBMIT_REPEATED_HOUR: MockEventValues = {
  title: 'Repeated hour',
  startAt: '2026-11-01T05:30:00.000Z',
  endAt: '2026-11-01T06:15:00.000Z',
  recurrence: { freq: 'daily' },
}

// #139: an overnight edit, 22:00 EDT to 02:00 EDT the next day: 240 minutes.
const SERIES_SUBMIT_OVERNIGHT: MockEventValues = {
  title: 'Night shift',
  startAt: '2026-07-07T02:00:00.000Z',
  endAt: '2026-07-07T06:00:00.000Z',
  recurrence: { freq: 'daily' },
}

// #393: an EDITED time on the New York spring-forward night, 01:00 EST to
// 04:00 EDT: 120 real minutes, 180 on the wall clock.
const SERIES_SUBMIT_SPRING_EDIT: MockEventValues = {
  title: 'Spring edit',
  startAt: '2026-03-08T06:00:00.000Z',
  endAt: '2026-03-08T08:00:00.000Z',
  recurrence: { freq: 'daily' },
}

// #609: 02:30–03:00 typed on the New York spring-forward day. 02:30 does not
// exist, so the instant lands past the gap at 03:30 EDT, after the 03:00 EDT
// end; the dialog sends the typed wall-clock slot alongside.
const SERIES_SUBMIT_SPRING_GAP: MockEventValues = {
  title: 'Spring gap',
  startAt: '2026-03-08T07:30:00.000Z',
  endAt: '2026-03-08T07:00:00.000Z',
  recurrence: { freq: 'daily' },
  wallClockSlot: { startMinutes: 150, durationMin: 30 },
}

// #619: an all-day save from the row dialog in America/Santiago. The dialog
// builds local 00:00 and 23:59; on 2026-09-06 local 00:00 is skipped (clocks
// jump to 01:00), so the start instant reads 01:00, one hour late.
const SERIES_SUBMIT_ALL_DAY_GAP: MockEventValues = {
  title: 'All day gap',
  allDay: true,
  startAt: '2026-09-06T04:00:00.000Z',
  endAt: '2026-09-07T02:59:00.000Z',
  recurrence: { freq: 'daily' },
}
const SERIES_SUBMIT_ALL_DAY_NORMAL: MockEventValues = {
  title: 'All day normal',
  allDay: true,
  startAt: '2026-09-05T04:00:00.000Z',
  endAt: '2026-09-06T03:59:00.000Z',
  recurrence: { freq: 'daily' },
}

vi.mock('@/lib/ui', () => ({
  buttonVariants: () => '',
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  AlertDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="alertdialog">{children}</div> : null,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  AlertDialogCancel: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  AlertDialogAction: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
}))

/**
 * What the real dialog emits on an UNTOUCHED save: its date/time fields hold
 * minutes, so a timed value is re-built without seconds, and an all-day value
 * is re-built as local 00:00–23:59 (cybond-specs#9). Neither need equal the
 * stored instants.
 */
function untouchedSubmit(initial: Partial<MockEventValues> | undefined): MockEventValues {
  const start = new Date(initial!.startAt!)
  const end = new Date(initial!.endAt!)
  const day = (d: Date, h: number, m: number): string =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).toISOString()
  return {
    ...initial,
    title: initial!.title!,
    description: initial!.description?.trim() || null,
    location: initial!.location?.trim() || null,
    color: initial!.color === 'default' ? null : (initial!.color ?? null),
    startAt: initial!.allDay ? day(start, 0, 0) : day(start, start.getHours(), start.getMinutes()),
    endAt: initial!.allDay ? day(end, 23, 59) : day(end, end.getHours(), end.getMinutes()),
  }
}

const MS_PER_HOUR = 60 * 60 * 1000

// #944: the weekly target the real dialog shows (and emits) for a tracked series
// stored with none: the rule's sessions per week. Set by each test that needs it.
let shownTarget = 3

// #932: what the dialog's "Per day" reports on a save, made from the list it
// was seeded with at mount (the real dialog reports the whole list for the
// rule's days whenever it changed). Set by each test that presses the button.
let perDayEdit: (seeded: readonly DayVariant[]) => readonly DayVariant[] = (seeded) => seeded

// The sharing a person changes in the dialog over what it was seeded with at
// mount. Set by each test that presses the button.
let sharingEdit: Partial<MockEventValues> = {}

// The rule fields updateSeries takes: a save that leaves Repeat and the time as
// seeded sends none of them, so a rule changed elsewhere since stands (#927).
const RULE_KEYS = [
  'freq',
  'weekdays',
  'dayOfMonth',
  'nthOrdinal',
  'nthWeekday',
  'month',
  'startMinutes',
  'durationMin',
  'until',
] as const

// Module-level mount counters — a persistent (broken) mount fires the mount
// effect once; a conditional (fixed) render remounts fresh on every reopen.
let eventMountCount = 0

vi.mock('@/components/forms/event-form-dialog', () => ({
  // EventFormDialog — surfaces data props as text.
  EventFormDialog: ({
    open,
    onOpenChange,
    onSubmit,
    initialValues,
    use24h,
    mode,
    showRecurrence,
    showTracking,
    showUsesGear,
    shareDetailsByDefault,
    editsSeries,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onSubmit: (values: MockEventValues) => void
    initialValues?: Partial<MockEventValues>
    use24h?: boolean
    mode?: 'create' | 'edit'
    showRecurrence?: boolean
    showTracking?: boolean
    showUsesGear?: boolean
    shareDetailsByDefault?: boolean
    editsSeries?: boolean
  }) => {
    React.useEffect(() => {
      eventMountCount += 1
    }, [])
    // Like the real dialog, the fields hold what it was seeded with at mount.
    const [seeded] = React.useState(initialValues)
    const recurrence = initialValues?.recurrence
    return open ? (
      <div role="dialog" aria-label="event-form">
        <span data-testid="evt-title">{initialValues?.title ?? ''}</span>
        <span data-testid="evt-start">{initialValues?.startAt ?? ''}</span>
        <span data-testid="evt-end">{initialValues?.endAt ?? ''}</span>
        <span data-testid="evt-all-day">{String(initialValues?.allDay ?? '')}</span>
        <span data-testid="evt-color">{initialValues?.color ?? ''}</span>
        <span data-testid="evt-location">{initialValues?.location ?? ''}</span>
        <span data-testid="evt-description">{initialValues?.description ?? ''}</span>
        <span data-testid="evt-visibility">{initialValues?.visibility ?? ''}</span>
        <span data-testid="evt-use24h">{String(use24h ?? '')}</span>
        <span data-testid="evt-mode">{mode ?? ''}</span>
        <span data-testid="evt-edits-series">{String(editsSeries ?? false)}</span>
        <span data-testid="evt-show-recurrence">{String(showRecurrence ?? 'default')}</span>
        <span data-testid="evt-show-tracking">{String(showTracking ?? 'default')}</span>
        <span data-testid="evt-tracked">{String(initialValues?.tracked ?? '')}</span>
        <span data-testid="evt-weekly-target">{String(initialValues?.weeklyTarget ?? '')}</span>
        <span data-testid="evt-recur-freq">{recurrence?.freq ?? ''}</span>
        <span data-testid="evt-recur-weekdays">{(recurrence?.weekdays ?? []).join(',')}</span>
        <span data-testid="evt-recur-day-of-month">{String(recurrence?.dayOfMonth ?? '')}</span>
        <span data-testid="evt-recur-nth-ordinal">{String(recurrence?.nthOrdinal ?? '')}</span>
        <span data-testid="evt-recur-nth-weekday">{String(recurrence?.nthWeekday ?? '')}</span>
        <span data-testid="evt-recur-month">{String(recurrence?.month ?? '')}</span>
        <span data-testid="evt-recur-until">{recurrence?.until ?? ''}</span>
        <span data-testid="evt-location-visible">
          {String(initialValues?.locationVisible ?? '')}
        </span>
        <span data-testid="evt-description-visible">
          {String(initialValues?.descriptionVisible ?? '')}
        </span>
        <span data-testid="evt-share-default">{String(shareDetailsByDefault ?? '')}</span>
        <span data-testid="evt-fixed">{String(initialValues?.fixed ?? '')}</span>
        <span data-testid="evt-details">{JSON.stringify(initialValues?.details ?? null)}</span>
        <span data-testid="evt-remind">{String(initialValues?.remindMinutesBefore ?? '')}</span>
        <span data-testid="evt-show-uses-gear">{String(showUsesGear ?? 'default')}</span>
        <span data-testid="evt-uses-gear">{String(initialValues?.usesGear ?? '')}</span>
        <span data-testid="evt-day-variants">
          {JSON.stringify(initialValues?.dayVariants ?? null)}
        </span>
        <span data-testid="evt-slots">{JSON.stringify(initialValues?.slots ?? null)}</span>
        <button type="button" onClick={() => onSubmit(EVENT_SUBMIT)}>
          event-save
        </button>
        <button type="button" onClick={() => onSubmit(EVENT_SUBMIT_UNFIXED_MOVED)}>
          event-save-unfixed-moved
        </button>
        <button type="button" onClick={() => onSubmit(untouchedSubmit(seeded))}>
          event-save-untouched
        </button>
        <button
          type="button"
          onClick={() => onSubmit({ ...untouchedSubmit(seeded), ...sharingEdit })}
        >
          save-sharing-edit
        </button>
        <button
          type="button"
          onClick={() => onSubmit({ ...untouchedSubmit(seeded), color: 'green' })}
        >
          series-save-colour-only
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({
              ...untouchedSubmit(seeded),
              description: undefined,
              location: undefined,
              color: undefined,
            })
          }
        >
          save-cleared-text
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({
              ...untouchedSubmit(seeded),
              recurrence: { ...seeded!.recurrence!, until: '2026-12-31' },
            })
          }
        >
          series-save-new-until
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({
              ...untouchedSubmit(seeded),
              recurrence: { ...seeded!.recurrence!, weekdays: [0, 6] },
            })
          }
        >
          series-save-new-weekdays
        </button>
        <button
          type="button"
          onClick={() => {
            const untouched = untouchedSubmit(seeded)
            const later = (iso: string | null | undefined): string =>
              new Date(new Date(iso!).getTime() + MS_PER_HOUR).toISOString()
            onSubmit({
              ...untouched,
              startAt: later(untouched.startAt),
              endAt: later(untouched.endAt),
            })
          }}
        >
          series-save-new-time
        </button>
        <button
          type="button"
          onClick={() => onSubmit({ ...untouchedSubmit(seeded), weeklyTarget: 5 })}
        >
          series-save-new-target
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({ ...untouchedSubmit(seeded), tracked: true, weeklyTarget: shownTarget })
          }
        >
          series-save-shown-target
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({ ...untouchedSubmit(seeded), tracked: false, weeklyTarget: null })
          }
        >
          series-save-untrack-only
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_FIXED)}>
          series-save-fixed
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_UNFIXED)}>
          series-save-unfixed
        </button>
        <button type="button" onClick={() => onSubmit(EVENT_SUBMIT_MIN)}>
          event-save-min
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_UNTRACKED)}>
          series-save-untracked
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_WEEKLY)}>
          series-save-weekly
        </button>
        <button type="button" onClick={() => onSubmit({ ...SERIES_SUBMIT_WEEKLY, usesGear: true })}>
          series-save-uses-gear
        </button>
        <button
          type="button"
          onClick={() => onSubmit({ ...SERIES_SUBMIT_WEEKLY, dayVariants: EDITED_VARIANTS })}
        >
          series-save-day-variants
        </button>
        <button
          type="button"
          onClick={() => onSubmit({ ...untouchedSubmit(seeded), slots: EDITED_SLOTS })}
        >
          series-save-slots
        </button>
        <button
          type="button"
          onClick={() =>
            onSubmit({
              ...untouchedSubmit(seeded),
              dayVariants: perDayEdit((seeded?.dayVariants ?? []) as readonly DayVariant[]),
            })
          }
        >
          series-save-per-day
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_DAILY_NO_UNTIL)}>
          series-save-daily
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_NO_RECURRENCE)}>
          series-save-no-recurrence
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_NO_END)}>
          series-save-no-end
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_REPEATED_HOUR)}>
          series-save-repeated-hour
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_OVERNIGHT)}>
          series-save-overnight
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_SPRING_EDIT)}>
          series-save-spring-edit
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_SPRING_GAP)}>
          series-save-spring-gap
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_ALL_DAY_GAP)}>
          series-save-all-day-gap
        </button>
        <button type="button" onClick={() => onSubmit(SERIES_SUBMIT_ALL_DAY_NORMAL)}>
          series-save-all-day-normal
        </button>
        <button type="button" onClick={() => onOpenChange(false)}>
          event-close
        </button>
      </div>
    ) : null
  },
}))

function makeEvent(over: Partial<EventActionsRow> = {}): EventActionsRow {
  return {
    id: 'evt-1',
    title: 'Dentist',
    startAt: '2026-07-02T09:00:00.000Z',
    endAt: '2026-07-02T10:00:00.000Z',
    allDay: false,
    color: 'red',
    location: 'Clinic',
    description: 'checkup',
    status: 'pending',
    visibility: 'private',
    locationVisible: true,
    descriptionVisible: false,
    fixed: false,
    details: EVENT_DETAILS,
    remindMinutesBefore: 30,
    imported: false,
    ...over,
  }
}

/** The time of `makeEvent`, as a save that sends a new one names it. */
const MADE_TIME: EventTime = {
  startAt: '2026-07-02T09:00:00.000Z',
  endAt: '2026-07-02T10:00:00.000Z',
  allDay: false,
}

/** Host exposing the one-off-event hook's controls as buttons. */
function EventHarness(props: {
  event: EventActionsRow
  tracked?: boolean
  use24h?: boolean
  shareDetailsByDefault?: boolean
}): React.JSX.Element {
  const { isComplete, completeLabel, isPending, handleComplete, openEdit, openDelete, dialogs } =
    useEventActions({ tracked: false, ...props })
  return (
    <>
      <span data-testid="is-complete">{String(isComplete)}</span>
      <button onClick={handleComplete} disabled={isPending}>
        {completeLabel}
      </button>
      <button onClick={openEdit}>edit-event</button>
      <button onClick={openDelete}>delete-event</button>
      {dialogs}
    </>
  )
}

/** Host exposing the series hook's controls as buttons. */
function SeriesHarness(props: {
  series: SeriesActionsRow
  use24h?: boolean
  initialEditOpen?: boolean
  onEditClosed?: () => void
  shareDetailsByDefault?: boolean
}): React.JSX.Element {
  const { isPending, openEdit, openDelete, dialogs } = useSeriesActions(props)
  return (
    <>
      <button onClick={openEdit} disabled={isPending}>
        edit-series
      </button>
      <button onClick={openDelete}>delete-series</button>
      {dialogs}
    </>
  )
}

/** An instant as the viewer's clock reads it, HH:MM. */
function localClock(instant: string | null): string {
  return new Date(instant ?? '').toTimeString().slice(0, 5)
}

function makeSeries(over: Partial<SeriesActionsRow> = {}): SeriesActionsRow {
  return {
    id: 'series-1',
    title: 'Stretch',
    description: 'daily notes',
    location: 'Home',
    color: 'blue',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
    tracked: true,
    fixed: false,
    weeklyTarget: 3,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 540,
    durationMin: 30,
    until: null,
    details: SERIES_DETAILS,
    remindMinutesBefore: 60,
    imported: false,
    usesGear: false,
    updatedAt: '2026-01-05T12:00:00.000Z',
    dayVariants: [],
    slots: [],
    ...over,
  }
}

describe('useEventActions (one-off events)', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    updateEventMock.mockClear().mockResolvedValue({ data: {} })
    deleteEventMock.mockClear().mockResolvedValue({ data: { success: true } })
    toastErrorMock.mockClear()
    eventMountCount = 0
  })

  // A habit is a tracked SERIES: a one-off's edit dialog offers no tracking.
  it('opens the event dialog without tracking — a one-off is never a habit', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-show-tracking')).toHaveTextContent('default')
    expect(screen.getByTestId('evt-tracked')).toHaveTextContent('false')
  })

  // Gear is filed under a series (#758): a one-off's edit dialog has no "Uses gear" switch.
  it('opens the event dialog without the Uses gear switch', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-show-uses-gear')).toHaveTextContent('default')
    expect(screen.getByTestId('evt-uses-gear')).toHaveTextContent('')
  })

  it('never sends usesGear to updateEvent', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'series-save-uses-gear' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalled())
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('usesGear')
  })

  it('opens the event dialog seeded from the current event row in edit mode', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} use24h />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-title')).toHaveTextContent('Dentist')
    expect(screen.getByTestId('evt-start')).toHaveTextContent('2026-07-02T09:00:00.000Z')
    expect(screen.getByTestId('evt-end')).toHaveTextContent('2026-07-02T10:00:00.000Z')
    expect(screen.getByTestId('evt-location')).toHaveTextContent('Clinic')
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('private')
    expect(screen.getByTestId('evt-use24h')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-mode')).toHaveTextContent('edit')
    expect(screen.getByTestId('evt-edits-series')).toHaveTextContent('false')
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual(EVENT_DETAILS)
    expect(screen.getByTestId('evt-remind')).toHaveTextContent('30')
    // One-off event edit site: submit path (updateEvent) discards recurrence.
    expect(screen.getByTestId('evt-show-recurrence')).toHaveTextContent('false')
  })

  it('remounts the event dialog fresh on each open (no stale draft on reopen)', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(eventMountCount).toBe(1)
    await user.click(screen.getByRole('button', { name: 'event-close' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(eventMountCount).toBe(2)
  })

  it('seeds empty optional fields when the event has null start/end/color/location/description', async () => {
    const user = userEvent.setup()
    render(
      <EventHarness
        event={makeEvent({
          startAt: null,
          endAt: null,
          color: null,
          location: null,
          description: null,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-start')).toHaveTextContent('')
    expect(screen.getByTestId('evt-end')).toHaveTextContent('')
    expect(screen.getByTestId('evt-color')).toHaveTextContent('')
    expect(screen.getByTestId('evt-location')).toHaveTextContent('')
    expect(screen.getByTestId('evt-description')).toHaveTextContent('')
  })

  it('seeds the Shared flags from the row and threads shareDetailsByDefault (new blocks)', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-location-visible')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-description-visible')).toHaveTextContent('false')
    expect(screen.getByTestId('evt-share-default')).toHaveTextContent('true')
  })

  it('saves an event edit via updateEvent with the mapped payload', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({
        id: 'evt-1',
        title: 'Edited event',
        startAt: '2026-07-02T09:30:00.000Z',
        endAt: '2026-07-02T10:30:00.000Z',
        allDay: false,
        timeSeen: MADE_TIME,
        color: 'blue',
        visibility: 'public',
        location: 'Office',
        description: 'notes',
        locationVisible: false,
        descriptionVisible: true,
        details: [{ id: 'n2', kind: 'note', text: 'Edited note', shared: false }],
        detailsSharedChanged: [],
        detailsBase: { opened: ['n1'], edited: [] },
        remindMinutesBefore: 10,
      }),
    )
    expect(refreshMock).toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })

  it('maps omitted optional event fields to null/false on save', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-min' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({
        id: 'evt-1',
        title: 'Minimal event',
        startAt: null,
        endAt: null,
        allDay: false,
        timeSeen: MADE_TIME,
        color: null,
        location: null,
        description: null,
      }),
    )
    // Unchanged details are not sent, so the stored list is left alone.
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('details')
    // No flags in the submit: none sent, so the stored ones are left alone.
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('locationVisible')
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('descriptionVisible')
    // Remind me not shown: no lead time sent, so the stored one is left alone.
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('remindMinutesBefore')
  })

  it('shows a toast and does not refresh when the event edit fails', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save event'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('marks a pending event complete via updateEvent({ status: completed })', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ status: 'pending' })} />)
    expect(screen.getByTestId('is-complete')).toHaveTextContent('false')
    await user.click(screen.getByRole('button', { name: 'Mark complete' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-1', status: 'completed' }),
    )
    expect(refreshMock).toHaveBeenCalled()
  })

  it('marks a completed event pending via updateEvent({ status: pending })', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ status: 'completed' })} />)
    expect(screen.getByTestId('is-complete')).toHaveTextContent('true')
    await user.click(screen.getByRole('button', { name: 'Mark pending' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-1', status: 'pending' }),
    )
  })

  it('shows a toast and does not refresh when the complete toggle fails', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'Mark complete' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not update event'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('deletes a one-off event via deleteEvent and refreshes', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
    expect(refreshMock).toHaveBeenCalled()
  })

  it('shows a toast and does not refresh when the event delete fails', async () => {
    deleteEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not delete event'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each([
    ['the edit', updateEventMock, ['edit-event', 'event-save']],
    ['the complete toggle', updateEventMock, ['Mark complete']],
    ['the delete', deleteEventMock, ['delete-event', 'Confirm delete']],
  ])('shows only the update notice when an older build runs %s', async (_, mock, clicks) => {
    mock.mockRejectedValueOnce(STALE())
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    for (const name of clicks) await user.click(screen.getByRole('button', { name }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Mark complete' })).toBeInTheDocument()
  })

  it('keeps the edit dialog open when an older build saves it', async () => {
    updateEventMock.mockRejectedValueOnce(STALE())
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledOnce())
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
  })
})

const DELETE_SERIES_TITLE = 'Delete this series?'
const DELETE_SERIES_DESCRIPTION = 'Past and completed events are always kept.'

describe('useEventActions — fixed (cybond-specs#9)', () => {
  beforeEach(() => {
    updateEventMock.mockClear()
    refreshMock.mockClear()
  })

  it('seeds the dialog with the row fixed flag', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-fixed')).toHaveTextContent('true')
  })

  it('turning Fixed off and moving the event is ONE updateEvent call carrying both', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-unfixed-moved' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({
      id: 'evt-1',
      startAt: '2026-07-02T11:00:00.000Z',
      endAt: '2026-07-02T12:00:00.000Z',
      fixed: false,
    })
  })

  it('an untouched save of a fixed event with seconds in its stored time sends no time', async () => {
    const user = userEvent.setup()
    render(
      <EventHarness
        event={makeEvent({
          fixed: true,
          startAt: '2026-07-02T09:00:30.000Z',
          endAt: '2026-07-02T10:00:45.000Z',
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'evt-1' })
    expect(payload).not.toHaveProperty('title')
    // Fixed was left as seeded, so the save sends no `fixed` either (#943).
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
    expect(payload).not.toHaveProperty('endAt')
    expect(payload).not.toHaveProperty('allDay')
  })

  it('an untouched save of a fixed UTC-midnight all-day event sends no time', async () => {
    const user = userEvent.setup()
    render(
      <EventHarness
        event={makeEvent({
          fixed: true,
          allDay: true,
          startAt: '2026-07-02T00:00:00.000Z',
          endAt: '2026-07-02T23:59:00.000Z',
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'evt-1' })
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
    expect(payload).not.toHaveProperty('endAt')
    expect(payload).not.toHaveProperty('allDay')
  })

  // #139: the dialog has one date, so it cannot show a stored row over a day
  // long; re-sending its re-built time would cut the row short.
  const LONG_ROW = { startAt: '2026-07-02T09:00:00.000Z', endAt: '2026-07-04T15:00:00.000Z' }

  it('an untouched save of a row over a day long that is not fixed sends no time (#139)', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ ...LONG_ROW, fixed: false })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: 'evt-1' })
    expect(payload).not.toHaveProperty('title')
    for (const key of ['startAt', 'endAt', 'allDay']) {
      expect(payload).not.toHaveProperty(key)
    }
  })

  it('a retimed save of a row over a day long sends the new time (#139)', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ ...LONG_ROW, fixed: false })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-unfixed-moved' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({
      startAt: '2026-07-02T11:00:00.000Z',
      endAt: '2026-07-02T12:00:00.000Z',
      allDay: false,
    })
  })

  it('switching Fixed on in the dialog sends fixed:true', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ fixed: false })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'series-save-fixed' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({ id: 'evt-1', fixed: true })
  })
})

// #943: Fixed was switched elsewhere (the calendar chip's lock) while the
// dialog was open, and a refresh re-rendered the row. A save that leaves the
// dialog's Fixed as seeded must not put the old value back.
describe('useEventActions — Fixed from a stale dialog (#943)', () => {
  beforeEach(() => {
    updateEventMock.mockClear().mockResolvedValue({ data: {} })
    refreshMock.mockClear()
  })

  async function saveAfterFixedElsewhere(
    opened: boolean,
    now: boolean,
    button: string,
  ): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent({ fixed: opened })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    view.rerender(<EventHarness event={makeEvent({ fixed: now })} />)
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    return updateEventMock.mock.calls[0]![0] as Record<string, unknown>
  }

  // A stale fixed:false beside the new time would lift updateEventFor's fixed
  // guard. With no `fixed` key the guard holds and the move is refused
  // ('refuses to move a fixed event unless the same call un-fixes it',
  // src/server/core/events.test.ts), so the event is never unfixed unasked.
  it('a move from a dialog opened before the event was fixed sends no fixed', async () => {
    const payload = await saveAfterFixedElsewhere(false, true, 'series-save-new-time')
    expect(payload).toMatchObject({ id: 'evt-1', startAt: '2026-07-02T10:00:00.000Z' })
    expect(payload).not.toHaveProperty('fixed')
  })

  it('a colour-only save from a dialog opened before the event was fixed sends no fixed', async () => {
    const payload = await saveAfterFixedElsewhere(false, true, 'series-save-colour-only')
    expect(payload).toMatchObject({ id: 'evt-1', color: 'green' })
    expect(payload).not.toHaveProperty('fixed')
  })

  // The dialog showed the time read-only, so it has no time to send, and the
  // Fixed it left on does not fix the event again.
  it('an untouched save from a dialog opened before the event was unfixed sends no fixed or time', async () => {
    const payload = await saveAfterFixedElsewhere(true, false, 'event-save-untouched')
    expect(payload).toMatchObject({ id: 'evt-1' })
    expect(payload).not.toHaveProperty('title')
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
    expect(payload).not.toHaveProperty('endAt')
    expect(payload).not.toHaveProperty('allDay')
  })

  it('turning Fixed off and moving still sends fixed:false with the time after a refresh', async () => {
    const payload = await saveAfterFixedElsewhere(true, true, 'event-save-unfixed-moved')
    expect(payload).toMatchObject({
      id: 'evt-1',
      startAt: '2026-07-02T11:00:00.000Z',
      endAt: '2026-07-02T12:00:00.000Z',
      fixed: false,
    })
  })

  // The row was fixed after it mounted but before Edit was clicked: the dialog
  // must open on the current value, so the time stays read-only and is not sent.
  it('opening after the row was fixed seeds the current fixed value', async () => {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent({ fixed: false })} />)
    view.rerender(<EventHarness event={makeEvent({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
  })

  it('switching Fixed on sends fixed:true after a refresh', async () => {
    const payload = await saveAfterFixedElsewhere(false, false, 'series-save-fixed')
    expect(payload).toMatchObject({ id: 'evt-1', fixed: true })
  })
})

describe('useSeriesActions — fixed (cybond-specs#9)', () => {
  beforeEach(() => {
    updateSeriesMock.mockClear()
  })

  it('seeds the series edit dialog with the series fixed flag', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-fixed')).toHaveTextContent('true')
  })

  it('an untouched save of a fixed series sends no rule (read-only, nothing to send)', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'series-1' })
    expect(payload).not.toHaveProperty('title')
    // Fixed was left as seeded, so the save sends no `fixed` either (#933).
    expect(payload).not.toHaveProperty('fixed')
    for (const key of RULE_KEYS) expect(payload).not.toHaveProperty(key)
  })

  it('turning Fixed off sends the rule with fixed:false in one call', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ fixed: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-unfixed' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      freq: 'weekly',
      weekdays: [1, 2],
      durationMin: 480,
      fixed: false,
    })
  })

  it('an untouched save of a series that is not fixed sends no rule either (#927)', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'series-1' })
    expect(payload).not.toHaveProperty('title')
    expect(payload).not.toHaveProperty('fixed')
    for (const key of RULE_KEYS) expect(payload).not.toHaveProperty(key)
  })

  // The pattern is compared as the dialog shows it, by freq: a stored field the
  // freq does not use (a monthly nth series' leftover day of month) is not a change.
  it.each([
    ['a monthly day-of-month', { freq: 'monthly', weekdays: null, dayOfMonth: 15 }],
    [
      'a monthly nth-weekday (with a leftover day of month)',
      { freq: 'monthly', weekdays: null, dayOfMonth: 15, nthOrdinal: 3, nthWeekday: 5 },
    ],
    ['a yearly', { freq: 'yearly', weekdays: null, dayOfMonth: 5, month: 3 }],
    ['a daily', { freq: 'daily', weekdays: [1, 3] }],
  ] as const)('an untouched save of %s series sends no rule (#927)', async (_name, over) => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ ...over })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0]
    for (const key of RULE_KEYS) expect(payload).not.toHaveProperty(key)
  })

  it('a save that changes the Repeat end alone sends the end alone (#930)', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-new-until' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect((payload.until as Date).getFullYear()).toBe(2026)
    for (const key of RULE_KEYS.filter((key) => key !== 'until')) {
      expect(payload).not.toHaveProperty(key)
    }
  })

  // #927: the dialog was opened before an "All in series" move or an "Every
  // <Weekday>" edit elsewhere. Saving only a new colour must not post the rule
  // it was seeded with, or the server rebuilds the series back to it.
  it('a colour-only save from a dialog opened before a rule change elsewhere sends no rule', async () => {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    // The newer rule lands while the dialog is open (a refresh re-renders the row).
    view.rerender(
      <SeriesHarness
        series={makeSeries({ weekdays: [2, 4], startMinutes: 600, durationMin: 45 })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'series-save-colour-only' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'series-1', color: 'green' })
    for (const key of RULE_KEYS) expect(payload).not.toHaveProperty(key)
  })

  // #930: the dialog was opened before a rule change elsewhere, and the person
  // changes one part of the rule. Only that part is sent: the server merges it
  // over the stored rule, so the newer weekdays, time or end stand.
  const PATTERN_KEYS = ['freq', 'weekdays', 'dayOfMonth', 'nthOrdinal', 'nthWeekday', 'month']
  const TIME_KEYS = ['startMinutes', 'durationMin']

  async function saveStale(button: string): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(
      <SeriesHarness
        series={makeSeries({
          weekdays: [2, 4],
          startMinutes: 600,
          durationMin: 45,
          until: '2027-03-01T04:59:59.999Z',
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it('a Repeat end-only save from a stale dialog sends the end alone (#930)', async () => {
    const payload = await saveStale('series-save-new-until')
    expect((payload.until as Date).getFullYear()).toBe(2026)
    for (const key of [...PATTERN_KEYS, ...TIME_KEYS]) expect(payload).not.toHaveProperty(key)
  })

  it('a weekdays-only save from a stale dialog sends the pattern, not the time or end (#930)', async () => {
    const payload = await saveStale('series-save-new-weekdays')
    expect(payload).toMatchObject({ freq: 'weekly', weekdays: [0, 6] })
    for (const key of [...TIME_KEYS, 'until']) expect(payload).not.toHaveProperty(key)
  })

  it('a time-only save from a stale dialog sends the start and length alone (#930)', async () => {
    const payload = await saveStale('series-save-new-time')
    expect(payload).toMatchObject({ startMinutes: 600, durationMin: 30 })
    for (const key of [...PATTERN_KEYS, 'until']) expect(payload).not.toHaveProperty(key)
  })

  it('sends a changed time with the time the dialog opened on', async () => {
    const payload = await saveStale('series-save-new-time')
    const { startMinutes, durationMin } = makeSeries()
    expect(payload).toMatchObject({ expectedTime: { startMinutes, durationMin } })
  })

  // Saved here and opened again before the page has the saved row.
  describe('opened again just after a save', () => {
    const SAVED_AT = '2026-01-05T12:00:01.000Z'
    const LATER = '2026-01-05T12:00:02.000Z'
    const WEEKENDS = [0, 6]

    /** Saves `button`, stored as `stored`, and opens the dialog again; `row` lands between. */
    async function reopenAfterSave(
      id: string,
      button: string,
      stored: Partial<SeriesActionsRow>,
      row?: Partial<SeriesActionsRow>,
    ): Promise<ReturnType<typeof userEvent.setup>> {
      updateSeriesMock.mockResolvedValueOnce({
        data: { ...makeSeries({ id, ...stored }), updatedAt: new Date(SAVED_AT) },
      })
      const user = userEvent.setup()
      const view = render(<SeriesHarness series={makeSeries({ id, slots: STORED_SLOTS })} />)
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
      if (row) view.rerender(<SeriesHarness series={makeSeries({ id, ...row })} />)
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      return user
    }

    it('opens on the time just saved, and names it as the one typed over', async () => {
      const saved = { startMinutes: 660, durationMin: 45 }
      const user = await reopenAfterSave('series-time-twice', 'series-save-new-time', saved)
      expect(localClock(screen.getByTestId('evt-start').textContent)).toBe('11:00')
      expect(localClock(screen.getByTestId('evt-end').textContent)).toBe('11:45')
      await user.click(screen.getByRole('button', { name: 'series-save-new-time' }))
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesMock.mock.calls[1]![0]).toMatchObject({
        startMinutes: 720,
        expectedTime: saved,
      })
    })

    it('opens on the days and extra times just saved, and names those times', async () => {
      const saved = { weekdays: WEEKENDS, slots: EDITED_SLOTS }
      const user = await reopenAfterSave('series-slots-twice', 'series-save-slots', saved)
      expect(screen.getByTestId('evt-recur-weekdays')).toHaveTextContent('0,6')
      expect(screen.getByTestId('evt-slots')).toHaveTextContent(JSON.stringify(EDITED_SLOTS))
      await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesMock.mock.calls[1]![0]).toMatchObject({ expectedSlots: EDITED_SLOTS })
    })

    it.each([
      { when: 'has caught up', updatedAt: SAVED_AT },
      { when: 'was changed again since', updatedAt: LATER },
    ])('opens on the row once it $when', async ({ updatedAt }) => {
      const row = { startMinutes: 720, durationMin: 60, updatedAt }
      const id = `series-row-${updatedAt}`
      const user = await reopenAfterSave(id, 'series-save-new-time', { startMinutes: 660 }, row)
      expect(localClock(screen.getByTestId('evt-start').textContent)).toBe('12:00')
      await user.click(screen.getByRole('button', { name: 'series-save-new-time' }))
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesMock.mock.calls[1]![0]).toMatchObject({
        expectedTime: { startMinutes: 720, durationMin: 60 },
      })
    })

    it('opens on the row after a save that was refused', async () => {
      updateSeriesMock.mockResolvedValueOnce({ error: SERIES_CHANGED })
      const user = userEvent.setup()
      render(<SeriesHarness series={makeSeries({ id: 'series-refused' })} />)
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      await user.click(screen.getByRole('button', { name: 'series-save-new-time' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(SERIES_CHANGED))
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      expect(localClock(screen.getByTestId('evt-start').textContent)).toBe('09:00')
    })
  })

  it('sends no opened time with a save that leaves the time alone', async () => {
    expect(await saveStale('series-save-new-weekdays')).not.toHaveProperty('expectedTime')
  })

  it('passes fixed through to updateSeries', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-fixed' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ id: 'series-1', fixed: true })
  })

  // #933: Fixed was switched elsewhere while the dialog was open. A save that
  // leaves the dialog's Fixed as seeded must not put the old value back.
  async function saveAfterFixedElsewhere(
    opened: boolean,
    button: string,
  ): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries({ fixed: opened })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(<SeriesHarness series={makeSeries({ fixed: !opened })} />)
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it('a save from a dialog opened before the series was fixed elsewhere sends no fixed (#933)', async () => {
    const payload = await saveAfterFixedElsewhere(false, 'series-save-colour-only')
    expect(payload).toMatchObject({ id: 'series-1', color: 'green' })
    expect(payload).not.toHaveProperty('fixed')
  })

  it('a save from a dialog opened before the series was unfixed elsewhere sends no fixed (#933)', async () => {
    const payload = await saveAfterFixedElsewhere(true, 'series-save-colour-only')
    expect(payload).toMatchObject({ id: 'series-1', color: 'green' })
    expect(payload).not.toHaveProperty('fixed')
  })

  // #933: a stale fixed:false beside a rule change would lift updateSeriesFor's
  // fixed guard. With no `fixed` key the guard holds and the save is refused
  // ('refuses a rule change on a fixed series unless the same call un-fixes it',
  // src/server/core/series.test.ts), so the series is never unfixed unasked.
  it('a rule change from a dialog opened before the series was fixed sends no fixed (#933)', async () => {
    const payload = await saveAfterFixedElsewhere(false, 'series-save-new-weekdays')
    expect(payload).toMatchObject({ freq: 'weekly', weekdays: [0, 6] })
    expect(payload).not.toHaveProperty('fixed')
  })
})

// The level and the two Shared switches: a save sends each only when the person
// changed it from what the dialog opened with, whatever was saved elsewhere since.
const SHARING_KEYS = ['visibility', 'locationVisible', 'descriptionVisible'] as const
type SharingChange = Partial<Pick<EventActionsRow, (typeof SHARING_KEYS)[number]>>

function sharingSent(mock: typeof updateEventMock): unknown {
  const payload = mock.mock.lastCall![0] as Record<string, unknown>
  return Object.fromEntries(Object.entries(payload).filter(([key]) => isSharingKey(key)))
}

function isSharingKey(key: string): boolean {
  return (SHARING_KEYS as readonly string[]).includes(key)
}

describe('useEventActions — the sharing a save sends', () => {
  const OPENED: SharingChange = {
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: false,
  }
  /** The same row, every part of its sharing saved elsewhere since. */
  const RESHARED: SharingChange = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
  }

  beforeEach(() => {
    updateEventMock.mockClear().mockResolvedValue({ data: {} })
    toastErrorMock.mockClear()
    sharingEdit = {}
  })

  async function saveOver(now: SharingChange, button: string): Promise<void> {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    view.rerender(<EventHarness event={makeEvent(now)} />)
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
  }

  it.each([
    ['the row as it opened', OPENED],
    ['the row reshared since', RESHARED],
  ])('sends none for an untouched level and switches, over %s', async (_name, now) => {
    await saveOver(now, 'series-save-colour-only')
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({ id: 'evt-1', color: 'green' })
    expect(sharingSent(updateEventMock)).toEqual({})
  })

  // Each change is what the row already holds by now: it is still sent.
  it.each<SharingChange>([
    { visibility: 'private' },
    { locationVisible: false },
    { descriptionVisible: true },
  ])('sends %j alone when only that changed', async (change) => {
    sharingEdit = change
    await saveOver(RESHARED, 'save-sharing-edit')
    expect(sharingSent(updateEventMock)).toEqual(change)
  })

  it('keeps showing what it opened with after a refresh', async () => {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    view.rerender(<EventHarness event={makeEvent(RESHARED)} />)
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('friends')
    expect(screen.getByTestId('evt-location-visible')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-description-visible')).toHaveTextContent('false')
  })

  it('opens on the current sharing, and sends none of it back', async () => {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent(OPENED)} />)
    view.rerender(<EventHarness event={makeEvent(RESHARED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('private')
    await user.click(screen.getByRole('button', { name: 'series-save-colour-only' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sharingSent(updateEventMock)).toEqual({})
  })

  // The dialog tells an edited list from an untouched one by the list it opened with.
  it('holds the detail blocks it opened with after a refresh, and opens on the current ones', async () => {
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    view.rerender(<EventHarness event={makeEvent({ ...OPENED, details: [] })} />)
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual(EVENT_DETAILS)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual([])
  })

  it('still sends the change on a second try, after a refused save and a refresh', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    sharingEdit = { visibility: 'busy' }
    const user = userEvent.setup()
    const view = render(<EventHarness event={makeEvent(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'save-sharing-edit' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save event'))

    view.rerender(<EventHarness event={makeEvent({ ...RESHARED, visibility: 'busy' })} />)
    await user.click(screen.getByRole('button', { name: 'save-sharing-edit' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sharingSent(updateEventMock)).toEqual({ visibility: 'busy' })
  })
})

describe('useSeriesActions — the sharing a save sends', () => {
  const OPENED: SharingChange = {
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: false,
  }
  /** The same series, every part of its sharing saved elsewhere since. */
  const RESHARED: SharingChange = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
  }

  beforeEach(() => {
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
    toastErrorMock.mockClear()
    sharingEdit = {}
  })

  async function saveOver(now: SharingChange, button: string): Promise<void> {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(<SeriesHarness series={makeSeries(now)} />)
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
  }

  it.each([
    ['the series as it opened', OPENED],
    ['the series reshared since', RESHARED],
  ])('sends none for an untouched level and switches, over %s', async (_name, now) => {
    await saveOver(now, 'series-save-colour-only')
    expect(updateSeriesMock.mock.lastCall![0]).toMatchObject({ id: 'series-1', color: 'green' })
    expect(sharingSent(updateSeriesMock)).toEqual({})
  })

  // Each change is what the series already holds by now: it is still sent.
  it.each<SharingChange>([
    { visibility: 'private' },
    { locationVisible: false },
    { descriptionVisible: true },
  ])('sends %j alone when only that changed', async (change) => {
    sharingEdit = change
    await saveOver(RESHARED, 'save-sharing-edit')
    expect(sharingSent(updateSeriesMock)).toEqual(change)
  })

  // The `?edit=` link opens the dialog with the page, with no click to take the seed.
  it('measures a dialog the page opened against what it opened with', async () => {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries(OPENED)} initialEditOpen />)
    view.rerender(<SeriesHarness series={makeSeries(RESHARED)} initialEditOpen />)
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('friends')
    expect(screen.getByTestId('evt-location-visible')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-description-visible')).toHaveTextContent('false')
    await user.click(screen.getByRole('button', { name: 'series-save-colour-only' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(sharingSent(updateSeriesMock)).toEqual({})
  })

  it('opens on the current sharing, and sends none of it back', async () => {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries(OPENED)} />)
    view.rerender(<SeriesHarness series={makeSeries(RESHARED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('private')
    await user.click(screen.getByRole('button', { name: 'series-save-colour-only' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(sharingSent(updateSeriesMock)).toEqual({})
  })

  // The dialog tells an edited list from an untouched one by the list it opened with.
  it('holds the detail blocks it opened with after a refresh, and opens on the current ones', async () => {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(<SeriesHarness series={makeSeries({ ...OPENED, details: [] })} />)
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual(SERIES_DETAILS)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual([])
  })

  it('still sends the change on a second try, after a refused save and a refresh', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    sharingEdit = { visibility: 'busy' }
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries(OPENED)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'save-sharing-edit' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save series'))

    view.rerender(<SeriesHarness series={makeSeries({ ...RESHARED, visibility: 'busy' })} />)
    await user.click(screen.getByRole('button', { name: 'save-sharing-edit' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sharingSent(updateSeriesMock)).toEqual({ visibility: 'busy' })
  })
})

describe('useSeriesActions — tracking from a stale dialog (#933)', () => {
  beforeEach(() => {
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
  })

  // The Events row's tracked switch turned tracking off while the dialog was open.
  async function saveAfterUntrackedElsewhere(button: string): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(<SeriesHarness series={makeSeries({ tracked: false })} />)
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it('a save that leaves tracking as seeded sends no tracking fields', async () => {
    const payload = await saveAfterUntrackedElsewhere('series-save-colour-only')
    expect(payload).toMatchObject({ id: 'series-1', color: 'green' })
    expect(payload).not.toHaveProperty('tracked')
    expect(payload).not.toHaveProperty('weeklyTarget')
  })

  it('a weekly-target-only save sends the target alone, not the seeded tracked', async () => {
    const payload = await saveAfterUntrackedElsewhere('series-save-new-target')
    expect(payload).toMatchObject({ weeklyTarget: 5 })
    expect(payload).not.toHaveProperty('tracked')
  })
})

// #944: a series stored with no weekly target (Google-imported, or tracked from
// the Events row switch) opens showing the rule's sessions per week; a save that
// leaves that field alone must not freeze the number as the person's goal.
describe('useSeriesActions weekly target left as shown (#944)', () => {
  beforeEach(() => {
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
  })

  async function save(series: SeriesActionsRow, button: string): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    render(<SeriesHarness series={series} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it.each([
    ['weekly on three days', { freq: 'weekly' as const, weekdays: [1, 3, 5] }, 3],
    ['daily', { freq: 'daily' as const, weekdays: [] }, 7],
    ['monthly', { freq: 'monthly' as const, weekdays: null, dayOfMonth: 4 }, 1],
  ])('sends no target for a null-target series on a %s rule', async (_name, rule, shown) => {
    shownTarget = shown
    const payload = await save(
      makeSeries({ tracked: true, weeklyTarget: null, ...rule }),
      'series-save-shown-target',
    )
    expect(payload).not.toHaveProperty('weeklyTarget')
    expect(payload).not.toHaveProperty('tracked')
  })

  it('still sends a target the person typed over the shown one', async () => {
    const payload = await save(
      makeSeries({ tracked: true, weeklyTarget: null }),
      'series-save-new-target',
    )
    expect(payload).toMatchObject({ weeklyTarget: 5 })
  })

  it('still sends a null target when tracking is turned off', async () => {
    const payload = await save(
      makeSeries({ tracked: true, weeklyTarget: null }),
      'series-save-untrack-only',
    )
    expect(payload).toMatchObject({ tracked: false, weeklyTarget: null })
  })
})

// #932: "Per day" sends only the weekdays the person changed in the dialog,
// compared with what it opened with, a cleared weekday as the bare weekday:
// updateSeries merges them over the stored variants, so another weekday's
// variant written since the dialog opened (an "Every <Weekday>" edit) stands.
describe('useSeriesActions — Per day from a stale dialog (#932)', () => {
  const NOTE: DetailBlock[] = [{ id: 'n1', kind: 'note', text: 'Chalk', shared: false }]
  const OPENED: readonly DayVariant[] = [
    { weekday: 1, title: 'Legs', durationMin: 45 },
    { weekday: 3, title: 'Arms', details: NOTE },
  ]

  beforeEach(() => {
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    perDayEdit = (seeded) => seeded
  })

  async function savePerDay(
    edit: (seeded: readonly DayVariant[]) => readonly DayVariant[],
    newer?: readonly DayVariant[],
  ): Promise<Record<string, unknown>> {
    perDayEdit = edit
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries({ dayVariants: OPENED })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    if (newer) view.rerender(<SeriesHarness series={makeSeries({ dayVariants: newer })} />)
    await user.click(screen.getByRole('button', { name: 'series-save-per-day' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
  }

  const renameMonday = (seeded: readonly DayVariant[]): readonly DayVariant[] =>
    seeded.map((v) => (v.weekday === 1 ? { ...v, title: 'Hills' } : v))

  it('sends the weekday it changed alone, not another as the dialog opened with it', async () => {
    const payload = await savePerDay(renameMonday, [
      { weekday: 1, title: 'Legs', durationMin: 45 },
      { weekday: 3, title: 'Core' },
    ])
    expect(payload.dayVariants).toEqual([
      { weekday: 1, title: 'Hills', durationMin: 45, keepDetails: true },
    ])
  })

  it('sends a weekday cleared in the dialog as the bare weekday', async () => {
    const payload = await savePerDay((seeded) => seeded.filter((v) => v.weekday !== 1))
    expect(payload.dayVariants).toEqual([{ weekday: 1 }])
  })

  it('a fresh dialog sends every weekday it changed or added, in weekday order', async () => {
    const payload = await savePerDay((seeded) => [
      { weekday: 5, title: 'Run' },
      ...renameMonday(seeded),
    ])
    expect(payload.dayVariants).toEqual([
      { weekday: 1, title: 'Hills', durationMin: 45, keepDetails: true },
      { weekday: 5, title: 'Run', keepDetails: true },
    ])
  })

  it("sends one time's fields of a weekday, not the weekday's other time", async () => {
    const evening = { weekday: 1, slot: 1, title: 'Stretch' }
    const payload = await savePerDay((seeded) => [...seeded, evening])
    expect(payload.dayVariants).toEqual([{ ...evening, keepDetails: true }])
  })

  it('reads a variant rebuilt with the same fields, in another key order, as unchanged', async () => {
    const payload = await savePerDay(() => [
      { durationMin: 45, title: 'Legs', weekday: 1 },
      { details: NOTE.map((block) => ({ ...block })), title: 'Arms', weekday: 3 },
    ])
    expect(payload).not.toHaveProperty('dayVariants')
  })

  it('sends no details it opened with, only that the stored ones stay', async () => {
    const payload = await savePerDay((seeded) =>
      seeded.map((v) => (v.weekday === 3 ? { ...v, title: 'Pull' } : v)),
    )
    expect(payload.dayVariants).toEqual([{ weekday: 3, title: 'Pull', keepDetails: true }])
  })

  it('sends a weekday added again without its details as having none', async () => {
    const payload = await savePerDay(() => [OPENED[0]!, { weekday: 3, title: 'Arms' }])
    expect(payload.dayVariants).toEqual([{ weekday: 3, title: 'Arms' }])
  })

  it('sends a weekday whose details alone changed, or that gained some', async () => {
    const payload = await savePerDay(() => [
      { weekday: 1, title: 'Legs', durationMin: 45, details: NOTE },
      { weekday: 3, title: 'Arms', details: [] },
    ])
    expect(payload.dayVariants).toEqual([
      { weekday: 1, title: 'Legs', durationMin: 45, details: NOTE },
      { weekday: 3, title: 'Arms', details: [] },
    ])
  })

  it('names the blocks whose Shared changed on each weekday it sends, against its opening', async () => {
    const shared = NOTE.map((block) => ({ ...block, shared: true }))
    const added: DetailBlock = { id: 'new', kind: 'note', text: 'Towel', shared: true }
    const payload = await savePerDay(() => [
      { weekday: 1, title: 'Legs' },
      { weekday: 3, title: 'Arms', details: [...shared, added] },
      { weekday: 5, details: [] },
    ])
    expect(payload.dayVariantsSharedChanged).toEqual([
      { weekday: 3, ids: ['n1'], base: { opened: ['n1'], edited: [] } },
      { weekday: 5, ids: [], base: { opened: ['c1'], edited: [] } },
    ])
  })

  it('names them on the one time of the weekday they changed at', async () => {
    const [seriesBlock] = SERIES_DETAILS
    const flipped = { ...seriesBlock!, shared: !seriesBlock!.shared }
    const evening = { weekday: 3, slot: 1, details: [flipped] }
    const payload = await savePerDay((seeded) => [...seeded, evening])
    expect(payload.dayVariants).toEqual([evening])
    expect(payload.dayVariantsSharedChanged).toEqual([
      { weekday: 3, slot: 1, ids: [flipped.id], base: { opened: [flipped.id], edited: [] } },
    ])
  })

  it('compares a weekday’s first own blocks with the series’, and names none without details', async () => {
    const [seriesBlock] = SERIES_DETAILS
    const flipped = { ...seriesBlock!, shared: !seriesBlock!.shared }
    const payload = await savePerDay((seeded) => [...seeded, { weekday: 5, details: [flipped] }])
    expect(payload.dayVariantsSharedChanged).toEqual([
      { weekday: 5, ids: [flipped.id], base: { opened: [flipped.id], edited: [] } },
    ])

    updateSeriesMock.mockClear()
    cleanup()
    expect(await savePerDay(renameMonday)).not.toHaveProperty('dayVariantsSharedChanged')
  })
})

describe('useSeriesActions', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
    deleteSeriesMock.mockClear().mockResolvedValue({ data: { success: true } })
    toastErrorMock.mockClear()
    eventMountCount = 0
  })

  it('opens the event dialog in edit mode seeded from a weekly series', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} use24h />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))

    expect(screen.getByTestId('evt-title')).toHaveTextContent('Stretch')
    expect(screen.getByTestId('evt-mode')).toHaveTextContent('edit')
    expect(screen.getByTestId('evt-edits-series')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-all-day')).toHaveTextContent('false')
    expect(screen.getByTestId('evt-color')).toHaveTextContent('blue')
    expect(screen.getByTestId('evt-location')).toHaveTextContent('Home')
    expect(screen.getByTestId('evt-description')).toHaveTextContent('daily notes')
    expect(screen.getByTestId('evt-visibility')).toHaveTextContent('private')
    expect(screen.getByTestId('evt-use24h')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('weekly')
    expect(screen.getByTestId('evt-recur-weekdays')).toHaveTextContent('1,3,5')
    expect(screen.getByTestId('evt-remind')).toHaveTextContent('60')
    // Series edit site: submit path (updateSeries) reads recurrence, so the
    // Repeat section stays on — showRecurrence is left at its default.
    expect(screen.getByTestId('evt-show-recurrence')).toHaveTextContent('default')

    // Anchor time-of-day matches startMinutes (540 = 9:00 AM local).
    const start = new Date(screen.getByTestId('evt-start').textContent!)
    expect(start.getHours()).toBe(9)
    expect(start.getMinutes()).toBe(0)
    const end = new Date(screen.getByTestId('evt-end').textContent!)
    expect((end.getTime() - start.getTime()) / 60000).toBe(30)
  })

  it('seeds a monthly day-of-month series anchored on the matching day (no month rollover for day 31)', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness
        series={makeSeries({
          freq: 'monthly',
          weekdays: null,
          dayOfMonth: 31,
          nthOrdinal: null,
          nthWeekday: null,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('monthly')
    expect(screen.getByTestId('evt-recur-day-of-month')).toHaveTextContent('31')
    expect(screen.getByTestId('evt-recur-nth-ordinal')).toHaveTextContent('')
    const start = new Date(screen.getByTestId('evt-start').textContent!)
    expect(start.getDate()).toBe(31)
  })

  it('seeds a monthly nth-weekday series', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness
        series={makeSeries({
          freq: 'monthly',
          weekdays: null,
          dayOfMonth: null,
          nthOrdinal: 3,
          nthWeekday: 4,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('monthly')
    expect(screen.getByTestId('evt-recur-nth-ordinal')).toHaveTextContent('3')
    expect(screen.getByTestId('evt-recur-nth-weekday')).toHaveTextContent('4')
    expect(screen.getByTestId('evt-recur-day-of-month')).toHaveTextContent('')
  })

  it('seeds a yearly Feb 29 series anchored on a leap year (no rollover into March)', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness
        series={makeSeries({
          freq: 'yearly',
          weekdays: null,
          dayOfMonth: 29,
          month: 2,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('yearly')
    expect(screen.getByTestId('evt-recur-month')).toHaveTextContent('2')
    expect(screen.getByTestId('evt-recur-day-of-month')).toHaveTextContent('29')
    const start = new Date(screen.getByTestId('evt-start').textContent!)
    expect(start.getMonth()).toBe(1) // February (0-based)
    expect(start.getDate()).toBe(29)
  })

  it('seeds a daily series with no rule fields', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null, durationMin: 15 })} />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('daily')
    expect(screen.getByTestId('evt-recur-weekdays')).toHaveTextContent('')
  })

  it('seeds the "ends on" date as a local YYYY-MM-DD string', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness series={makeSeries({ until: '2026-12-31T18:00:00.000Z' })} />, // 1pm EST local
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-until')).toHaveTextContent('2026-12-31')
  })

  it('seeds an empty "ends on" when the series has no until', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ until: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-until')).toHaveTextContent('')
  })

  it('seeds empty optional fields when the series has null color/location/description', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness series={makeSeries({ color: null, location: null, description: null })} />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-color')).toHaveTextContent('')
    expect(screen.getByTestId('evt-location')).toHaveTextContent('')
    expect(screen.getByTestId('evt-description')).toHaveTextContent('')
  })

  it('remounts the series edit dialog fresh on each open (no stale draft on reopen)', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(eventMountCount).toBe(1)
    await user.click(screen.getByRole('button', { name: 'event-close' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(eventMountCount).toBe(2)
  })

  it('seeds the series Shared flags from the row and threads shareDetailsByDefault', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-location-visible')).toHaveTextContent('false')
    expect(screen.getByTestId('evt-description-visible')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-share-default')).toHaveTextContent('true')
  })

  it('saves a weekly edit via updateSeries with mapped startMinutes/durationMin/rule fields', async () => {
    const user = userEvent.setup()
    // The text, color and every part of the rule differ from the fixture's, so
    // each one is sent.
    render(
      <SeriesHarness
        series={makeSeries({
          description: 'old notes',
          location: 'Park',
          color: 'green',
          weekdays: [2],
          startMinutes: 480,
          durationMin: 60,
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))

    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({
      id: 'series-1',
      title: 'Edited stretch',
      description: 'daily notes',
      location: 'Home',
      color: 'blue',
      visibility: 'busy',
      locationVisible: true,
      freq: 'weekly',
      weekdays: [1, 3, 5],
      startMinutes: 540, // 9:00 AM local
      durationMin: 30,
      details: [
        { id: 'l1', kind: 'link', label: 'Video', url: 'https://v.example.com', shared: false },
      ],
      detailsSharedChanged: [],
      detailsBase: { opened: ['c1'], edited: [] },
      remindMinutesBefore: 0,
    })
    // Left as the dialog opened, so it is not sent.
    expect(payload).not.toHaveProperty('descriptionVisible')
    expect(payload.dayOfMonth).toBeUndefined()
    expect(payload.nthOrdinal).toBeUndefined()
    expect(payload.nthWeekday).toBeUndefined()
    expect(payload.month).toBeUndefined()
    const until = payload.until as Date
    expect(until.getFullYear()).toBe(2026)
    expect(until.getMonth()).toBe(11)
    expect(until.getDate()).toBe(31)

    expect(refreshMock).toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })

  // A row missing a rule field its freq reads (a bad write, or a script) still opens the
  // dialog: the anchor falls back to the 1st, January, and the field is left unseeded.
  it.each([
    ['a yearly row with no month or day', { freq: 'yearly', weekdays: null } as const, 0, 1],
    ['a monthly day-mode row with no day', { freq: 'monthly', weekdays: null } as const, 0, 1],
  ])('seeds %s on 1 January', async (_name, over, monthIndex, day) => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries(over)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    const start = new Date(screen.getByTestId('evt-start').textContent!)
    expect(start.getMonth()).toBe(monthIndex)
    expect(start.getDate()).toBe(day)
    expect(screen.getByTestId('evt-recur-day-of-month')).toHaveTextContent('')
    expect(screen.getByTestId('evt-recur-month')).toHaveTextContent('')
  })

  it('leaves weekdays unseeded for a weekly row with none', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-freq')).toHaveTextContent('weekly')
    expect(screen.getByTestId('evt-recur-weekdays')).toHaveTextContent('')
  })

  it('leaves the weekday unseeded for a monthly nth row with none', async () => {
    const user = userEvent.setup()
    render(
      <SeriesHarness
        series={makeSeries({ freq: 'monthly', weekdays: null, nthOrdinal: 2, nthWeekday: null })}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-recur-nth-ordinal')).toHaveTextContent('2')
    expect(screen.getByTestId('evt-recur-nth-weekday')).toHaveTextContent('')
  })

  // #758: the series edit dialog shows the "Uses gear" switch, seeded from the row.
  it('shows the Uses gear switch seeded from the series', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ usesGear: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-show-uses-gear')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-uses-gear')).toHaveTextContent('true')
  })

  it('seeds an unmarked series with the Uses gear switch off', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-uses-gear')).toHaveTextContent('false')
  })

  it('sends usesGear to updateSeries when the dialog reports it changed', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-uses-gear' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ id: 'series-1', usesGear: true })
  })

  it('leaves usesGear out of updateSeries when the dialog does not report it', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ usesGear: true })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('usesGear')
  })

  // cybond-specs#46: the dialog's "Per day" section is seeded from the series and
  // its edit is saved through updateSeries' dayVariants.
  it("seeds the dialog with the series' per-day fields", async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ dayVariants: STORED_VARIANTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-day-variants')).toHaveTextContent(
      JSON.stringify(STORED_VARIANTS),
    )
  })

  it('sends dayVariants to updateSeries when the dialog reports them', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ dayVariants: STORED_VARIANTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-day-variants' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      id: 'series-1',
      dayVariants: EDITED_VARIANTS,
    })
  })

  it('leaves dayVariants out of updateSeries when the dialog does not report them', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ dayVariants: STORED_VARIANTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('dayVariants')
  })

  it('saves a daily edit with no until as until: null', async () => {
    const user = userEvent.setup()
    // Weekly with an end: the daily pattern and the cleared end are both changes.
    render(<SeriesHarness series={makeSeries({ until: '2027-03-01T04:59:59.999Z' })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-daily' }))

    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ freq: 'daily', startMinutes: 540, durationMin: 15 })
    expect(payload.until).toBeNull()
    expect(payload.weekdays).toBeUndefined()
    expect(payload).not.toHaveProperty('locationVisible')
    expect(payload).not.toHaveProperty('descriptionVisible')
    expect(payload).not.toHaveProperty('remindMinutesBefore')
  })

  it('defaults durationMin to 0 when the submit carries no endAt', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-no-end' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ startMinutes: 540, durationMin: 0 })
  })

  it('guards against submitting with no recurrence (toast, no updateSeries call)', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-no-recurrence' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('A series must repeat — choose a repeat option'),
    )
    expect(updateSeriesMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows a toast and does not refresh when the series edit save fails', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save series'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  // cybond-specs#58: the extra times are seeded and saved as one list.
  it('seeds the dialog with the extra times as it opened, and sends the list it reports', async () => {
    const user = userEvent.setup()
    const view = render(<SeriesHarness series={makeSeries({ slots: STORED_SLOTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    view.rerender(<SeriesHarness series={makeSeries()} />)
    expect(screen.getByTestId('evt-slots')).toHaveTextContent(JSON.stringify(STORED_SLOTS))
    await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      slots: EDITED_SLOTS,
      // As the dialog opened, never as refreshed since: the server compares them.
      expectedSlots: STORED_SLOTS,
    })
  })

  it('says the times changed elsewhere, stays open and loads them', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: SERIES_TIMES_CHANGED })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ slots: STORED_SLOTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(SERIES_TIMES_CHANGED))
    // Open, so nothing typed is lost; the latest row is on its way.
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('says which Fixed session is in the way, and keeps the dialog open', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: fixedSessionInTheWay('Wed, Jan 6, 9:00 AM') })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ slots: STORED_SLOTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(fixedSessionInTheWay('Wed, Jan 6, 9:00 AM')),
    )
    // Nothing changed elsewhere: the person changes one time at a time from here.
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the series changed elsewhere when no times were sent, stays open and loads it', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: SERIES_CHANGED })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(SERIES_CHANGED))
    // Open, so nothing typed is lost; the latest row is on its way.
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('sends the extra times again when the person agrees to lose an edited plan', async () => {
    updateSeriesMock.mockResolvedValueOnce({
      error: EDITED_PLANS_ERROR,
      editedPlans: [
        { id: 'evt-9', title: 'Core', date: '2026-01-06', startAt: '2026-01-06T18:30:00.000Z' },
      ],
    })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ slots: STORED_SLOTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
    await user.click(await screen.findByRole('button', { name: 'Save anyway' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    const [first, second] = updateSeriesMock.mock.calls.map(([input]) => input)
    expect(first).toMatchObject({ slots: EDITED_SLOTS, expectedSlots: STORED_SLOTS })
    expect(second).toEqual({ ...first, replaceEditedPlans: ['evt-9'] })
  })

  it('leaves the extra times out of a save that does not report them', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ slots: STORED_SLOTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalled())
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('slots')
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('expectedSlots')
  })

  it.each([
    [SERIES_SLOT_CLASH_ERROR, { fieldErrors: { slots: [SERIES_SLOT_CLASH_ERROR] } }],
    [SERIES_SLOTS_IMPORTED, SERIES_SLOTS_IMPORTED],
    ['Could not save series', { fieldErrors: { slots: ['Another reason'] } }],
  ])('toasts why the extra times were refused: %s', async (message, error) => {
    updateSeriesMock.mockResolvedValueOnce({ error })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-slots' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(message))
  })

  // A Per day start or length is a rule change, refused on a fixed series.
  it('toasts the fixed-series refusal as it is, and keeps the dialog open', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: SERIES_FIXED })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ dayVariants: STORED_VARIANTS })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-day-variants' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(SERIES_FIXED))
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('auto-opens the edit dialog when initialEditOpen is set (?edit= deep link)', () => {
    render(<SeriesHarness series={makeSeries()} initialEditOpen />)
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(screen.getByTestId('evt-title')).toHaveTextContent('Stretch')
  })

  it('calls onEditClosed when the edit dialog closes (#617)', async () => {
    const user = userEvent.setup()
    const onEditClosed = vi.fn()
    render(<SeriesHarness series={makeSeries()} initialEditOpen onEditClosed={onEditClosed} />)
    expect(onEditClosed).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'event-close' }))
    expect(onEditClosed).toHaveBeenCalledTimes(1)
  })

  it('does not call onEditClosed when the edit dialog opens (#617)', async () => {
    const user = userEvent.setup()
    const onEditClosed = vi.fn()
    render(<SeriesHarness series={makeSeries()} onEditClosed={onEditClosed} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(onEditClosed).not.toHaveBeenCalled()
  })

  it('calls onEditClosed after a successful save (#617)', async () => {
    const user = userEvent.setup()
    const onEditClosed = vi.fn()
    render(<SeriesHarness series={makeSeries()} initialEditOpen onEditClosed={onEditClosed} />)
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(onEditClosed).toHaveBeenCalledTimes(1))
  })

  it('shows the retry text and keeps the form open when the series events were not updated', async () => {
    const retry = "Couldn't update this series' upcoming events. Save again to retry."
    updateSeriesMock.mockResolvedValueOnce({ error: retry })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} initialEditOpen />)
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(retry))
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
  })

  it('does not call onEditClosed when the save fails (#617)', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    const onEditClosed = vi.fn()
    render(<SeriesHarness series={makeSeries()} initialEditOpen onEditClosed={onEditClosed} />)
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save series'))
    expect(onEditClosed).not.toHaveBeenCalled()
  })

  it('shows tracking in the series edit dialog, seeded from the series', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ tracked: false, weeklyTarget: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    expect(screen.getByTestId('evt-show-tracking')).toHaveTextContent('true')
    expect(screen.getByTestId('evt-tracked')).toHaveTextContent('false')
    expect(screen.getByTestId('evt-weekly-target')).toHaveTextContent('')
    expect(JSON.parse(screen.getByTestId('evt-details').textContent!)).toEqual(SERIES_DETAILS)
  })

  it('passes changed tracking through to updateSeries, and omits it when the submit has none', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ tracked: false, weeklyTarget: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() =>
      expect(updateSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ tracked: true, weeklyTarget: 3 }),
      ),
    )

    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-daily' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    const second = updateSeriesMock.mock.calls[1]![0] as Record<string, unknown>
    expect(second).not.toHaveProperty('tracked')
    expect(second).not.toHaveProperty('weeklyTarget')
  })

  it('keeps a stored weekly target when the submit carries no tracking', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ tracked: true, weeklyTarget: 5 })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-daily' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('weeklyTarget')
  })

  it('sends no details key on a series save whose submit has none', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-daily' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('details')
  })

  it('switching a habit series to untracked clears its weekly target', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-untracked' }))
    await waitFor(() =>
      expect(updateSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ tracked: false, weeklyTarget: null }),
      ),
    )
  })

  it('opens the two-mode delete confirm dialog with the series copy', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    expect(screen.getByText(DELETE_SERIES_TITLE)).toBeInTheDocument()
    expect(screen.getByText(DELETE_SERIES_DESCRIPTION)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keep events' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete future events too' })).toBeInTheDocument()
  })

  it('deletes keeping events via deleteSeries({ mode: "keep" })', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(screen.getByRole('button', { name: 'Keep events' }))
    await waitFor(() =>
      expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'keep' }),
    )
    expect(refreshMock).toHaveBeenCalled()
  })

  it('deletes future events too via deleteSeries({ mode: "deleteFuture" })', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(screen.getByRole('button', { name: 'Delete future events too' }))
    await waitFor(() =>
      expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'deleteFuture' }),
    )
    expect(refreshMock).toHaveBeenCalled()
  })

  it('shows a toast and does not refresh when the series delete fails', async () => {
    deleteSeriesMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(screen.getByRole('button', { name: 'Keep events' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not delete series'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each(['Keep events', 'Delete future events too'])(
    'toasts the retry text when the delete’s write failed (%s, #494)',
    async (choice) => {
      deleteSeriesMock.mockResolvedValueOnce({ error: SERIES_DELETE_FAILED })
      const user = userEvent.setup()
      render(<SeriesHarness series={makeSeries()} />)
      await user.click(screen.getByRole('button', { name: 'delete-series' }))
      await user.click(screen.getByRole('button', { name: choice }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(SERIES_DELETE_FAILED))
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
      expect(refreshMock).not.toHaveBeenCalled()
    },
  )

  it('keeps the edit dialog and shows only the update notice when an older build saves', async () => {
    updateSeriesMock.mockRejectedValueOnce(STALE())
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('shows only the update notice when an older build deletes the series', async () => {
    deleteSeriesMock.mockRejectedValueOnce(STALE())
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(screen.getByRole('button', { name: 'Keep events' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toastErrorMock).toHaveBeenCalledOnce()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'edit-series' })).toBeInTheDocument()
  })
})

// #423: a title stored past the cap (200) before it existed. A save that leaves
// the title as the dialog showed it sends none, so the server keeps it whole and
// every other edit still saves; a title the person changed is sent as typed.
describe('a title stored past the cap (#423)', () => {
  const LEGACY_TITLE = 'x'.repeat(250)
  const TITLE_REFUSED = {
    error: {
      formErrors: [],
      fieldErrors: { title: ['Too big: expected string to have <=200 characters'] },
    },
  }

  beforeEach(() => {
    refreshMock.mockClear()
    updateEventMock.mockClear().mockResolvedValue({ data: {} })
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
    toastErrorMock.mockClear()
  })

  it('a series save that leaves the title alone sends no title', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ title: LEGACY_TITLE })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-new-target' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: 'series-1', weeklyTarget: 5 })
    expect(payload).not.toHaveProperty('title')
    expect(refreshMock).toHaveBeenCalled()
  })

  it('a series save compares the title with the one the dialog opened with', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    // Renamed elsewhere while the dialog showed the old title.
    rerender(<SeriesHarness series={makeSeries({ title: 'Renamed' })} />)
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).not.toHaveProperty('title')
  })

  it('a series save with a changed title sends it', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ title: LEGACY_TITLE })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ title: 'Edited stretch' })
  })

  const NEWER_TEXT = { description: 'new notes', location: 'Park', color: 'red' }

  it('a series save leaves out the text and color the person did not change', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    // Changed elsewhere while the dialog showed the old ones.
    rerender(<SeriesHarness series={makeSeries(NEWER_TEXT)} />)
    await user.click(screen.getByRole('button', { name: 'series-save-colour-only' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    const payload = updateSeriesMock.mock.calls[0]![0]
    expect(payload).toMatchObject({ id: 'series-1', color: 'green' })
    expect(payload).not.toHaveProperty('description')
    expect(payload).not.toHaveProperty('location')
  })

  it('an untouched series save sends no text or color, however it is stored', async () => {
    const user = userEvent.setup()
    const stored = [
      {},
      { description: null, location: null, color: null },
      { description: '', location: '', color: 'default' },
      { description: 'notes\n', location: ' Home ', color: 'blue' },
    ]
    for (const text of stored) {
      updateSeriesMock.mockClear()
      const view = render(<SeriesHarness series={makeSeries(text)} />)
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      view.rerender(<SeriesHarness series={makeSeries(NEWER_TEXT)} />)
      await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
      const payload = updateSeriesMock.mock.calls[0]![0]
      for (const key of Object.keys(NEWER_TEXT)) expect(payload).not.toHaveProperty(key)
      view.unmount()
    }
  })

  it('a series save sends a cleared description, location and color as null', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'save-cleared-text' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      description: null,
      location: null,
      color: null,
    })
  })

  it('a series dialog opened again starts from the newer text and color', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={makeSeries()} />)
    rerender(<SeriesHarness series={makeSeries(NEWER_TEXT)} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      description: 'daily notes',
      location: 'Home',
      color: 'blue',
    })
  })

  it('a refused title says so, and keeps the dialog open', async () => {
    updateSeriesMock.mockResolvedValueOnce(TITLE_REFUSED)
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('A title can be up to 200 characters'),
    )
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the series has been deleted', async () => {
    updateSeriesMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-new-time' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('This series has been deleted.'),
    )
  })

  it('another field refusal keeps the plain message', async () => {
    updateSeriesMock.mockResolvedValueOnce({
      error: { formErrors: [], fieldErrors: { location: ['Too big'] } },
    })
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-weekly' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not save series'))
  })

  it('an event save that leaves the title alone sends no title', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ title: LEGACY_TITLE })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: 'evt-1' })
    expect(payload).not.toHaveProperty('title')
  })

  it('an event save with a changed title sends it', async () => {
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent({ title: LEGACY_TITLE })} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({ title: 'Edited event' })
  })

  it('a refused event title says so, and keeps the dialog open', async () => {
    updateEventMock.mockResolvedValueOnce(TITLE_REFUSED)
    const user = userEvent.setup()
    render(<EventHarness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'edit-event' }))
    await user.click(screen.getByRole('button', { name: 'event-save' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('A title can be up to 200 characters'),
    )
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
  })
})

// #393: the series dialog seeds and stores the slot's WALL-CLOCK length. The
// anchor for a weekly series is today, so on a DST change day the real length
// differs from the shown one. TZ is America/New_York for this whole file.
describe('useSeriesActions across a DST change (#393)', () => {
  beforeEach(() => {
    updateSeriesMock.mockClear().mockResolvedValue({ data: {} })
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** The time as seeded is never sent back, so the rule keeps its own start and length (#930). */
  function expectTimeKept(payload: Record<string, unknown>): void {
    expect(payload).not.toHaveProperty('startMinutes')
    expect(payload).not.toHaveProperty('durationMin')
  }

  /** Opens on `now` and saves the time as seeded with a new Repeat end: the end alone is sent. */
  async function seedAndSave(
    now: string,
    durationMin: number,
    startMinutes = 60,
  ): Promise<{ start: Date; end: Date; payload: Record<string, unknown> }> {
    vi.setSystemTime(new Date(now))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ startMinutes, durationMin })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    const start = new Date(screen.getByTestId('evt-start').textContent!)
    const end = new Date(screen.getByTestId('evt-end').textContent!)
    await user.click(screen.getByRole('button', { name: 'series-save-new-until' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    return { start, end, payload: updateSeriesMock.mock.calls[0]![0] as Record<string, unknown> }
  }

  it('seeds 01:00 + 120 min as 01:00–03:00 on the spring-forward day and keeps 120', async () => {
    // Sunday 2026-03-08, 10:00 local. 01:00–03:00 is only 60 real minutes.
    const { start, end, payload } = await seedAndSave('2026-03-08T14:00:00.000Z', 120)
    expect(start.toISOString()).toBe('2026-03-08T06:00:00.000Z')
    expect([end.getDate(), end.getHours(), end.getMinutes()]).toEqual([8, 3, 0])
    expect(end.toISOString()).toBe('2026-03-08T07:00:00.000Z')
    expectTimeKept(payload)
  })

  it('seeds 01:00 + 60 min as 01:00–02:00 on the fall-back day and keeps 60', async () => {
    // Sunday 2026-11-01, 10:00 local. 01:00–02:00 is 120 real minutes.
    const { start, end, payload } = await seedAndSave('2026-11-01T15:00:00.000Z', 60)
    expect(start.toISOString()).toBe('2026-11-01T05:00:00.000Z')
    expect([end.getDate(), end.getHours(), end.getMinutes()]).toEqual([1, 2, 0])
    expect(end.toISOString()).toBe('2026-11-01T07:00:00.000Z')
    expectTimeKept(payload)
  })

  it('keeps the length of a slot that starts in the skipped hour (02:30 + 30 min)', async () => {
    // 02:30 does not exist on 2026-03-08: the start resolves to the gap's end,
    // 03:00 EDT, as generation resolves it (#589). The end follows by 30 minutes.
    const { start, end, payload } = await seedAndSave('2026-03-08T14:00:00.000Z', 30, 150)
    expect(start.toISOString()).toBe('2026-03-08T07:00:00.000Z')
    expect(end.toISOString()).toBe('2026-03-08T07:30:00.000Z')
    expectTimeKept(payload)
  })

  it('keeps the length of a slot that starts as the skipped hour does (02:00 + 60 min)', async () => {
    const { start, end, payload } = await seedAndSave('2026-03-08T14:00:00.000Z', 60, 120)
    expect(start.toISOString()).toBe('2026-03-08T07:00:00.000Z')
    expect(end.toISOString()).toBe('2026-03-08T08:00:00.000Z')
    expectTimeKept(payload)
  })

  // #589: the seed ends where generation's `slotEnd` does (#584): `durationMin`
  // after the later of the asked wall clock and where the start landed.
  it('seeds 02:30 + 60 min as 03:00–04:00 EDT on the spring-forward day', async () => {
    const { start, end } = await seedAndSave('2026-03-08T14:00:00.000Z', 60, 150)
    expect(start.toISOString()).toBe('2026-03-08T07:00:00.000Z')
    expect(end.toISOString()).toBe('2026-03-08T08:00:00.000Z')
  })

  it('seeds 01:30 + 60 min ending at the gap end, 03:00 EDT, on the spring-forward day', async () => {
    const { start, end } = await seedAndSave('2026-03-08T14:00:00.000Z', 60, 90)
    expect(start.toISOString()).toBe('2026-03-08T06:30:00.000Z')
    expect(end.toISOString()).toBe('2026-03-08T07:00:00.000Z')
  })

  it('seeds 02:00 + 75 min ending later than 02:00 + 60 min on the spring-forward day', async () => {
    const sixty = await seedAndSave('2026-03-08T14:00:00.000Z', 60, 120)
    updateSeriesMock.mockClear()
    cleanup()
    const seventyFive = await seedAndSave('2026-03-08T14:00:00.000Z', 75, 120)
    expect(sixty.end.toISOString()).toBe('2026-03-08T08:00:00.000Z')
    expect(seventyFive.end.toISOString()).toBe('2026-03-08T08:15:00.000Z')
    expect(seventyFive.end.getTime()).toBeGreaterThan(sixty.end.getTime())
  })

  it('stores an overnight edit as its start and a positive length past midnight (#139)', async () => {
    vi.setSystemTime(new Date('2026-07-06T15:00:00.000Z'))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-overnight' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      startMinutes: 1320,
      durationMin: 240,
    })
  })

  it('stores the real length when the repeated hour makes the wall clock run backwards', async () => {
    vi.setSystemTime(new Date('2026-11-01T15:00:00.000Z'))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-repeated-hour' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ startMinutes: 90, durationMin: 45 })
  })

  // The anchor is today, so on a change day a slot that starts or ends in the
  // skipped hour is SHOWN up to an hour off. A save that changes Repeat but not
  // the time must still keep the rule's start and length as they were: it
  // sends no time at all (#930). 88 renders and saves per
  // day: past the default 5 s when the full suite runs files in parallel.
  const DST_SWEEP_TIMEOUT_MS = 20_000
  it.each([
    ['spring-forward', '2026-03-08T14:00:00.000Z'],
    ['fall-back', '2026-11-01T15:00:00.000Z'],
  ])(
    'a Repeat-only save on the %s day sends no start or length',
    async (_name, now) => {
      vi.setSystemTime(new Date(now))
      const user = userEvent.setup()
      // In and around 01:00–03:00, plus midnight and a slot crossing it.
      const STARTS = [0, 45, 60, 90, 105, 120, 135, 150, 165, 180, 1410]
      const LENGTHS = [15, 30, 45, 60, 90, 105, 120, 180]
      const drifted: string[] = []
      for (const startMinutes of STARTS) {
        for (const durationMin of LENGTHS) {
          updateSeriesMock.mockClear()
          const view = render(<SeriesHarness series={makeSeries({ startMinutes, durationMin })} />)
          await user.click(screen.getByRole('button', { name: 'edit-series' }))
          const start = new Date(screen.getByTestId('evt-start').textContent!)
          const end = new Date(screen.getByTestId('evt-end').textContent!)
          if (end.getTime() <= start.getTime()) drifted.push(`${startMinutes}+${durationMin} seed`)
          await user.click(screen.getByRole('button', { name: 'series-save-new-until' }))
          await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
          const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
          if ('startMinutes' in payload || 'durationMin' in payload) {
            drifted.push(
              `${startMinutes}+${durationMin} sent ${String(payload.startMinutes)}+${String(payload.durationMin)}`,
            )
          }
          view.unmount()
        }
      }
      expect(drifted).toEqual([])
    },
    DST_SWEEP_TIMEOUT_MS,
  )

  // #436: the dialog is seeded from the day it opened on. A save that crosses
  // midnight must still compare against that seed, not one re-derived on the
  // next day, or an untouched spring-forward slot is stored longer or later
  // (saved with a new Repeat end, so a time read off a later seed would be sent, #930).
  it.each([
    // 23:50 local the night of the change, saved at 00:10 the next day.
    ['spring-forward', '2026-03-09T03:50:00.000Z', '2026-03-09T04:10:00.000Z'],
    ['day before spring-forward', '2026-03-08T04:50:00.000Z', '2026-03-08T05:10:00.000Z'],
    ['fall-back', '2026-11-02T04:50:00.000Z', '2026-11-02T05:10:00.000Z'],
  ])(
    'a Repeat-only save opened late on the %s day and saved after midnight keeps the time',
    async (_name, openedAt, savedAt) => {
      const user = userEvent.setup()
      // Ends in the skipped hour, ends as it does, starts in it, starts as it does.
      const RULES = [
        [60, 60],
        [90, 60],
        [150, 60],
        [120, 60],
        [60, 120],
      ] as const
      const drifted: string[] = []
      for (const [startMinutes, durationMin] of RULES) {
        updateSeriesMock.mockClear()
        vi.setSystemTime(new Date(openedAt))
        const view = render(<SeriesHarness series={makeSeries({ startMinutes, durationMin })} />)
        await user.click(screen.getByRole('button', { name: 'edit-series' }))
        vi.setSystemTime(new Date(savedAt))
        await user.click(screen.getByRole('button', { name: 'series-save-new-until' }))
        await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
        const payload = updateSeriesMock.mock.calls[0]![0] as Record<string, unknown>
        if ('startMinutes' in payload || 'durationMin' in payload) {
          drifted.push(
            `${startMinutes}+${durationMin} sent ${String(payload.startMinutes)}+${String(payload.durationMin)}`,
          )
        }
        view.unmount()
      }
      expect(drifted).toEqual([])
    },
  )

  it('an edited time on the spring-forward day stores the shown start and wall-clock length', async () => {
    vi.setSystemTime(new Date('2026-03-08T14:00:00.000Z'))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-spring-edit' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    // 01:00–04:00 as shown: 180, not the 120 real minutes.
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ startMinutes: 60, durationMin: 180 })
  })

  // #609: never the 03:30 start and −30 length the instants read as.
  it('a time typed in the skipped hour stores the typed start and length', async () => {
    vi.setSystemTime(new Date('2026-03-08T14:00:00.000Z'))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'series-save-spring-gap' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({ startMinutes: 150, durationMin: 30 })
  })

  // #619: the whole day is 0 / 1439 even where local midnight does not exist.
  it.each([
    ['series-save-all-day-normal', '2026-09-05'],
    ['series-save-all-day-gap', '2026-09-06'],
  ])('an all-day save (%s, %s) in Santiago stores 0 and 1439', async (button) => {
    const pinnedZone = process.env.TZ
    process.env.TZ = 'America/Santiago'
    try {
      vi.setSystemTime(new Date('2026-09-05T15:00:00.000Z'))
      const user = userEvent.setup()
      render(<SeriesHarness series={makeSeries({ freq: 'daily', weekdays: null })} />)
      await user.click(screen.getByRole('button', { name: 'edit-series' }))
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
      expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
        startMinutes: 0,
        durationMin: 1439,
      })
    } finally {
      process.env.TZ = pinnedZone
    }
  })

  it('seeds a slot that crosses midnight onto the next local day', async () => {
    vi.setSystemTime(new Date('2026-07-01T15:00:00.000Z'))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries({ startMinutes: 1410, durationMin: 60 })} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    const end = new Date(screen.getByTestId('evt-end').textContent!)
    expect([end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2, 0, 30])
  })
})
