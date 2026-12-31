import * as React from 'react'
import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { ALREADY_SAVED } from '@/lib/already-saved'
import { CalendarClient } from './calendar-client'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { EARLIER_TRY_REFUSED, NOT_SENT_AGAIN } from '@/components/forms/create-once'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  NOT_ON_SERIES_DAY,
  SERIES_DAY_CROSSING_ERROR,
  SERIES_DAY_FREQ_ERROR,
  SERIES_EDIT_FAILED,
  SERIES_VARIANT_DAYS_ERROR,
  SERIES_VARIANT_SLOT_ERROR,
} from '@/lib/schemas/event-bulk'
import { FIXED_EVENT_ERROR, SERIES_FIXED } from '@/lib/fixed-refusals'
import { fixedSessionInTheWay } from '@/lib/refusals'
import type { SeriesPatternLink } from '@/lib/series-pattern-words'
import {
  NOTHING_MOVED,
  TIME_CHANGED_ELSEWHERE,
  timeRefusalText,
  type EventTime,
} from '@/lib/time-changed'

// ── shared mock functions ──────────────────────────────────────────────────

const refreshMock = vi.fn()
const replaceMock = vi.fn()
const pushMock = vi.fn()
const createEventMock = vi.fn()
const updateEventMock = vi.fn()
const deleteEventMock = vi.fn()
const createSeriesMock = vi.fn()
const fetchOpenedCountMock = vi.fn()
const createDaySeriesMock = vi.fn()
const createEventsMock = vi.fn()
const moveEventsMock = vi.fn()
const updateSeriesOccurrencesMock = vi.fn()
const updateSeriesDayMock = vi.fn()
const toastErrorMock = vi.fn()
const toastInfoMock = vi.fn()

const onOpenChangeSpy = vi.fn<(open: boolean) => void>()

// ── module mocks ───────────────────────────────────────────────────────────

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock, replace: replaceMock, push: pushMock }),
}))

/** What an action call rejects with in a tab still running an older build. */
function staleBuild(): UnrecognizedActionError {
  return new UnrecognizedActionError('Server Action not found')
}

/**
 * A save from an older build: the shared notice alone, the grid still mounted
 * and only re-seeded from the props it holds (no refresh from that tab).
 */
async function expectStaleNotice(): Promise<void> {
  await waitFor(() =>
    expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
  )
  expect(toastErrorMock).toHaveBeenCalledTimes(1)
  await waitFor(() =>
    expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe('1'),
  )
  expect(refreshMock).not.toHaveBeenCalled()
}

/**
 * The event dialog, open again after a save from an older build: nothing was
 * stored, so what the person typed is still theirs to copy before a reload.
 */
async function findKeptDraft(mode: 'edit' | 'create'): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: 'event-form' })
  expect(dialog.dataset.mode).toBe(mode)
  return dialog
}

vi.mock('@/server/actions/events', () => ({
  createEvent: (input: unknown) => createEventMock(input),
  updateEvent: (input: unknown) => updateEventMock(input),
  deleteEvent: (input: unknown) => deleteEventMock(input),
}))

vi.mock('@/server/actions/series', () => ({
  createSeries: (input: unknown) => createSeriesMock(input),
  createDaySeries: (input: unknown) => createDaySeriesMock(input),
}))

vi.mock('@/lib/opened-count', () => ({
  fetchOpenedCount: (ask: unknown) => fetchOpenedCountMock(ask),
}))

vi.mock('@/server/actions/chat-mutations', () => ({
  createEvents: (input: unknown) => createEventsMock(input),
}))

vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: (input: unknown) => moveEventsMock(input),
  updateSeriesOccurrences: (input: unknown) => updateSeriesOccurrencesMock(input),
  updateSeriesDay: (input: unknown) => updateSeriesDayMock(input),
}))

// The props CalendarClient hands SelectionToolbar (rendered by the grid mock).
const toolbar = vi.hoisted(() => ({
  props: null as null | {
    readonly ctx: unknown
    readonly confirmFixed: unknown
    readonly onChanged: () => void
    readonly onDeleted: (count: number) => void
  },
}))

vi.mock('@/components/calendar/selection-toolbar', () => ({
  SelectionToolbar: (props: NonNullable<typeof toolbar.props>) => {
    toolbar.props = props
    return (
      <button type="button" onClick={props.onChanged}>
        toolbar-changed
      </button>
    )
  },
}))

// Answers the page's confirmLockedChange gave the library, in order.
const lockedAnswers = vi.hoisted(() => [] as boolean[])
// The Shift flag each press on the mock chip delivered (cybond-specs#26).
const chipPressShift = vi.hoisted(() => [] as boolean[])

// ── CalendarNavigator mock: the grid under a chosen view ────────────────────
// The navigator's own header, URL and shortcuts are covered in its own test;
// here it hands the grid a fixed range and records the callbacks.

const nav = vi.hoisted(() => ({
  view: 'week' as 'day' | '3day' | 'week' | 'month',
  // Day of January 2026 the navigator is anchored on.
  anchorDay: 6,
  picked: null as Date | null,
  expandedDate: undefined as string | undefined,
  goTo: vi.fn<(date: Date) => void>(),
  openDay: vi.fn<(date: Date) => void>(),
  onExpandedDayChange: vi.fn<(day: Date | null) => void>(),
  props: null as null | Record<string, unknown>,
}))

vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: (props: {
    readonly onCreate: () => void
    readonly showSleep: boolean
    readonly onShowSleepChange: (show: boolean) => void
    readonly addMenu: React.ReactNode
    readonly children: (n: unknown) => React.ReactNode
  }) => {
    nav.props = props
    // As in the real navigator, moving its view or date re-renders only the
    // navigator, never the page around it.
    const [, setMoves] = React.useState(0)
    const move = (to: { view?: typeof nav.view; anchorDay?: number }): void => {
      Object.assign(nav, to)
      setMoves((n) => n + 1)
    }
    // The header's one row (#803): the sleeping-hours switch and the page's
    // Add menu, both handed in as props.
    return (
      <div data-testid="navigator">
        <button type="button" onClick={props.onCreate}>
          trigger-create-shortcut
        </button>
        <button
          type="button"
          data-enabled={String(props.showSleep)}
          onClick={() => props.onShowSleepChange(!props.showSleep)}
        >
          nav-sleep-switch
        </button>
        <button type="button" onClick={() => move({ view: 'day' })}>
          nav-to-day
        </button>
        <button type="button" onClick={() => move({ view: 'week' })}>
          nav-to-week
        </button>
        <button type="button" onClick={() => move({ view: 'month' })}>
          nav-to-month
        </button>
        <button type="button" onClick={() => move({ anchorDay: 13 })}>
          nav-next-week
        </button>
        <button type="button" onClick={() => move({})}>
          nav-same-place
        </button>
        {props.addMenu}
        {props.children({
          view: nav.view,
          anchor: new Date(2026, 0, nav.anchorDay),
          picked: nav.picked,
          expandedDate: nav.expandedDate,
          goTo: nav.goTo,
          openDay: nav.openDay,
          onExpandedDayChange: nav.onExpandedDayChange,
        })}
      </div>
    )
  },
}))

interface MonthCalendarViewProps {
  readonly date: Date
  readonly events: ReadonlyArray<MockLibEvent>
  readonly use24h?: boolean
  readonly onDayClick?: (date: Date) => void
  readonly onEventClick?: (e: MockLibEvent) => void
  readonly onEventMove?: unknown
  readonly onEventDelete?: unknown
  readonly onEventEdit?: unknown
  readonly selectionToolbar?: unknown
  readonly selectedEventIds?: readonly string[]
  readonly className?: string
}

// ── @/lib/ui mock ──────────────────────────────────────────────────────────

interface MockLibEvent {
  readonly id: string
  readonly title: string
  readonly subtitle?: string
  readonly start: string
  readonly end: string
  readonly color?: string
  readonly colorHex?: string
  readonly location?: string
  readonly description?: string
  readonly allDay?: boolean
  readonly completed?: boolean
  readonly completable?: boolean
  readonly locked?: boolean
  readonly recurrenceDays?: readonly string[]
  readonly recurrenceFrequency?: string
}

interface MockDayWindow {
  readonly wake: number
  readonly sleep: number
}

interface MockCreatePayload {
  readonly title: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
  readonly color?: string
  readonly location?: string
  readonly description?: string
  readonly activityId?: string | null
}

interface MockCreateRequest {
  readonly slot: { readonly start: string; readonly end: string }
  readonly draft?: {
    readonly title?: string
    readonly color?: string
    readonly location?: string
    readonly description?: string
  }
}

interface WeekCalendarViewProps {
  readonly defaultWeekStart?: string
  readonly events?: ReadonlyArray<MockLibEvent>
  readonly onEventMove?: (e: MockLibEvent) => void
  readonly onEventResize?: (e: MockLibEvent) => void
  readonly onEventDelete?: (e: MockLibEvent) => void
  readonly onEventRestore?: (e: MockLibEvent) => void
  readonly onEventEdit?: (e: MockLibEvent) => void
  readonly onEventClick?: (piece: MockLibEvent, ctx: { readonly source: MockLibEvent }) => void
  readonly onEventDuplicate?: (e: MockLibEvent) => void
  readonly onEventCreate?: (e: MockCreatePayload) => void
  readonly hoverShrinkCreate?: boolean
  readonly onEventToggleComplete?: (e: MockLibEvent) => void
  readonly onEventToggleLock?: (e: MockLibEvent) => void
  readonly onCreateRequestDismiss?: () => void
  readonly createRequest?: MockCreateRequest | null
  readonly dayCount?: number
  readonly date?: Date
  readonly hideNav?: boolean
  readonly onDateChange?: (date: Date, source: string) => void
  readonly onExpandedDayChange?: (day: Date | null) => void
  readonly resyncToken?: string | number
  readonly hourStart?: number
  readonly hourCount?: number
  readonly sleepEnabled?: boolean
  readonly fixedWindow?: boolean
  readonly expandedDate?: string
  readonly sleepStart?: number
  readonly sleepEnd?: number
  readonly dayWindows?: readonly MockDayWindow[]
  readonly use24h?: boolean
  readonly renderEventPopover?: (e: MockLibEvent) => React.ReactNode
  readonly lockLabel?: string
  readonly unlockLabel?: string
  readonly selectionToolbar?: (ctx: Record<string, unknown>) => React.ReactNode
  readonly selectedEventIds?: readonly string[]
  readonly confirmLockedChange?: (ctx: {
    readonly action: 'move' | 'delete' | 'edit'
    readonly events: readonly MockLibEvent[]
  }) => boolean | Promise<boolean>
}

interface MockEventFormRecurrence {
  readonly freq: string
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
  readonly nthOrdinal?: number
  readonly nthWeekday?: number
  readonly month?: number
  readonly until?: string | null
}

interface MockEventFormValues {
  readonly title: string
  readonly startAt?: string | null
  readonly endAt?: string | null
  readonly allDay?: boolean
  readonly color?: string | null
  readonly location?: string | null
  readonly description?: string | null
  readonly visibility?: string
  readonly keepPrivate?: boolean
  readonly recurrence?: MockEventFormRecurrence | null
  readonly tracked?: boolean
  readonly weeklyTarget?: number | null
  readonly fixed?: boolean
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly details?: readonly unknown[]
  readonly remindMinutesBefore?: number | null
  readonly repeatOn?: readonly number[]
  readonly wallClockSlot?: { readonly startMinutes: number; readonly durationMin: number }
}

interface MockEventFormDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onSubmit: (values: MockEventFormValues) => void
  readonly initialValues?: Partial<MockEventFormValues>
  readonly baselineValues?: Partial<MockEventFormValues>
  readonly openedUnsaved?: boolean
  readonly use24h?: boolean
  readonly mode?: 'create' | 'edit'
  readonly defaultVisibility?: string
  readonly shareDetailsByDefault?: boolean
  readonly showRepeatOn?: boolean
  readonly myTemplates?: readonly { readonly name: string }[]
  readonly onSaveAsTemplate?: (name: string) => Promise<unknown>
  readonly imported?: boolean
  readonly offerKeepPrivate?: boolean
  readonly seriesOccurrence?: boolean
  readonly importLinked?: boolean
  readonly seriesLink?: { readonly pattern: string; readonly href: string }
}

// The library event the popover Edit action delivers; id matches EVENTS[0].
const STUB_EDIT_LIB_EVENT: MockLibEvent = {
  id: 'evt-1',
  title: 'Test event',
  start: '2026-01-06T09:00:00.000Z',
  end: '2026-01-06T10:00:00.000Z',
  color: 'blue',
  location: 'Gym',
  description: 'leg day',
  allDay: true,
}

// What the grid's own copy of evt-1 holds over its row until the next re-seed: a
// drag or a popover Save draws at once.
let chipDrawn: Partial<MockLibEvent> = {}

// What the library's popover can change before its Save hands over to the sheet.
// It sends the time to the minute, and no location or description as undefined.
const POPOVER_EDITS: Readonly<Record<string, Partial<MockLibEvent>>> = {
  nothing: { location: undefined, description: undefined },
  title: { title: 'Typed in the popover' },
  start: { start: '2026-01-06T09:30:00.000Z' },
  end: { end: '2026-01-06T10:30:00.000Z' },
  color: { color: 'green' },
  location: { location: 'Typed place' },
  description: { description: 'Typed words' },
}

// The FINISHED edit the app-owned EventFormDialog emits on Save.
const STUB_EDIT_VALUES: MockEventFormValues = {
  title: 'Edited title',
  startAt: '2026-01-06T09:30:00.000Z',
  endAt: '2026-01-06T10:30:00.000Z',
  allDay: false,
  color: 'violet',
  location: 'Office',
  description: 'notes',
  visibility: 'public',
  locationVisible: false,
  descriptionVisible: true,
  details: [{ id: 'n9', kind: 'note', text: 'Edited note', shared: false }],
  remindMinutesBefore: 30,
}

// cybond-specs#9: the user turned Fixed off AND moved the event in one save.
const STUB_UNFIXED_MOVED_VALUES: MockEventFormValues = {
  title: 'Locked event',
  startAt: '2026-01-06T22:00:00.000Z',
  endAt: '2026-01-06T23:00:00.000Z',
  allDay: false,
  fixed: false,
}

/**
 * What the real dialog emits on an UNTOUCHED save: its date/time fields hold
 * minutes, so a timed value is re-built without seconds, and an all-day value
 * is re-built as local 00:00–23:59 (cybond-specs#9). Neither need equal the
 * stored instants. The seeded details are not emitted (unchanged list).
 */
function untouchedSubmit(initial: Partial<MockEventFormValues> | undefined): MockEventFormValues {
  const start = new Date(initial!.startAt!)
  const end = new Date(initial!.endAt!)
  const day = (d: Date, h: number, m: number): string =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).toISOString()
  return {
    ...initial,
    // Edit mode emits `details` only when the list changed.
    details: undefined,
    // The library's 'default' colour is emitted as null (no colour).
    color: initial!.color === 'default' ? null : initial!.color,
    title: initial!.title!,
    startAt: initial!.allDay ? day(start, 0, 0) : day(start, start.getHours(), start.getMinutes()),
    endAt: initial!.allDay ? day(end, 23, 59) : day(end, end.getHours(), end.getMinutes()),
  }
}

/**
 * #616: evt-1 retimed to 02:30–03:00 on New York's spring-forward day, as the
 * dialog emits it: the local Date constructor builds the skipped 02:30 at
 * 03:30 EDT, so the typed slot travels beside the instants. Built at click
 * time, in the zone the test sets.
 */
function gapSubmit(): MockEventFormValues {
  return {
    title: 'Test event',
    startAt: new Date(2026, 2, 8, 2, 30).toISOString(),
    endAt: new Date(2026, 2, 8, 3, 0).toISOString(),
    wallClockSlot: { startMinutes: 150, durationMin: 30 },
    allDay: false,
    color: null,
    location: 'Gym',
    description: 'leg day',
    visibility: 'public',
  }
}

// A minimal edit (all optional fields omitted) → exercises the ?? fallbacks.
const STUB_EDIT_VALUES_MIN: MockEventFormValues = { title: 'Minimal edit' }

/** What `event-form-save-changed` sends over an untouched save; each test sets its own. */
let changedValues: Partial<MockEventFormValues> = {}

// evt-1 renamed and nothing else changed: the edit a weekday's own write can hold.
const STUB_RENAMED_VALUES: MockEventFormValues = {
  title: 'Long run',
  color: null,
  location: 'Gym',
  description: 'leg day',
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: false,
  remindMinutesBefore: 10,
}

// A timed evt-1 moved half an hour in the dialog, nothing else changed.
const STUB_RETIMED_VALUES: MockEventFormValues = {
  ...STUB_RENAMED_VALUES,
  title: 'Test event',
  startAt: '2026-01-06T09:30:00.000Z',
  endAt: '2026-01-06T10:30:00.000Z',
  allDay: false,
}

// The same retime a whole day later: another local date in every zone.
const STUB_REDATED_VALUES: MockEventFormValues = {
  ...STUB_RETIMED_VALUES,
  startAt: '2026-01-07T09:30:00.000Z',
  endAt: '2026-01-07T10:30:00.000Z',
}

// The days of January 2026 a Shift drag-create spans: Monday 5 to Wednesday 7.
const SPAN_DAYS = [5, 6, 7] as const

// A recurring "New event" submit. Times are built via the local Date
// constructor (9:30-10:15 LOCAL) rather than a fixed UTC instant, so the
// component's local-wall-clock derivation (`localMinutesSinceMidnight`)
// yields startMinutes 570 / durationMin 45 in any host TZ — the dispatch's
// worked example, made TZ-invariant.
const STUB_RECURRING_VALUES: MockEventFormValues = {
  title: 'Standup',
  startAt: new Date(2026, 0, 6, 9, 30).toISOString(),
  endAt: new Date(2026, 0, 6, 10, 15).toISOString(),
  allDay: false,
  color: 'blue',
  location: 'Office',
  description: 'daily sync',
  visibility: 'busy',
  recurrence: { freq: 'weekly', weekdays: [1, 3, 5], until: '2026-09-30' },
  details: [
    { id: 'l1', kind: 'link', label: 'Call', url: 'https://meet.example.com', shared: false },
  ],
}

// A "New habit" submit with Repeat turned off: the dialog clears tracking
// (a habit is a tracked series), so it arrives untracked.
const STUB_TRACKED_VALUES: MockEventFormValues = {
  title: 'Long hike',
  startAt: '2026-01-10T15:00:00.000Z',
  endAt: '2026-01-10T19:00:00.000Z',
  tracked: false,
  weeklyTarget: null,
  remindMinutesBefore: 0,
}

// A one-off "New event" on Tue 6 Jan, 9:30-10:15 local, with Repeat on Thu
// and Sat picked (cybond-specs#19): three independent events, one per day.
const STUB_REPEAT_ON_VALUES: MockEventFormValues = {
  title: 'Lift',
  startAt: new Date(2026, 0, 6, 9, 30).toISOString(),
  endAt: new Date(2026, 0, 6, 10, 15).toISOString(),
  allDay: false,
  repeatOn: [6, 4],
}

// A tracked recurring "New habit" submit.
const STUB_TRACKED_RECURRING_VALUES: MockEventFormValues = {
  ...STUB_RECURRING_VALUES,
  title: 'Run',
  tracked: true,
  weeklyTarget: 3,
  remindMinutesBefore: 60,
}

vi.mock('@/lib/ui', async (importOriginal) => {
  const { Label, RadioGroup, RadioGroupItem } = await importOriginal<typeof import('@/lib/ui')>()
  const AlertClose = React.createContext<(open: boolean) => void>(() => {})
  const MenuState = React.createContext<{
    readonly open: boolean
    readonly setOpen: (open: boolean) => void
  }>({ open: false, setOpen: () => {} })
  return {
    Label,
    RadioGroup,
    RadioGroupItem,
    WeekCalendarView: (props: WeekCalendarViewProps) => (
      <div
        data-testid="week-calendar-view"
        data-hour-start={props.hourStart !== undefined ? String(props.hourStart) : undefined}
        data-hour-count={props.hourCount !== undefined ? String(props.hourCount) : undefined}
        data-sleep-enabled={
          props.sleepEnabled !== undefined ? String(props.sleepEnabled) : undefined
        }
        data-fixed-window={String(props.fixedWindow ?? '')}
        data-expanded-date={props.expandedDate}
        data-has-event-click={String('onEventClick' in props)}
        // toLibraryEvent mapping assertions (evt-1 = null color → 'default').
        data-evt0-color={props.events?.[0]?.color ?? ''}
        data-evt0-all-day={String(props.events?.[0]?.allDay ?? '')}
        data-evt0-location={props.events?.[0]?.location ?? ''}
        data-evt0-description={props.events?.[0]?.description ?? ''}
        data-evt0-completed={String(props.events?.[0]?.completed ?? '')}
        data-evt0-completable={String(props.events?.[0]?.completable ?? '')}
        // No activity link survives on a library event (activities retired).
        data-evt0-has-activity-id={String('activityId' in (props.events?.[0] ?? {}))}
        // evt-done: truthy color passes through.
        data-evt1-color={props.events?.[1]?.color ?? ''}
        data-evt1-completed={String(props.events?.[1]?.completed ?? '')}
        // evt-locked: persisted lock flag seeded onto the library event.
        data-evt-locked={String(props.events?.find((e) => e.id === 'evt-locked')?.locked ?? '')}
        data-use24h={String(props.use24h ?? '')}
        data-lock-label={props.lockLabel ?? ''}
        data-unlock-label={props.unlockLabel ?? ''}
        data-day-windows-length={String(props.dayWindows?.length ?? '')}
        data-day-windows-wake0={String(props.dayWindows?.[0]?.wake ?? '')}
        data-resync-token={String(props.resyncToken ?? '')}
        data-day-count={String(props.dayCount ?? '')}
        data-date={props.date?.toDateString() ?? ''}
        data-hide-nav={String(props.hideNav ?? '')}
        // Hover-shrink create works only with onEventCreate passed too.
        data-hover-shrink-create={String(props.hoverShrinkCreate ?? '')}
        data-has-event-create={String(props.onEventCreate !== undefined)}
        // createRequest reopen contract (Duplicate).
        data-has-create-request={String(props.createRequest != null)}
        data-cr-start={props.createRequest?.slot.start ?? ''}
        data-cr-end={props.createRequest?.slot.end ?? ''}
        data-cr-has-activity={String('activityId' in (props.createRequest ?? {}))}
        data-cr-draft-title={props.createRequest?.draft?.title ?? ''}
        data-cr-draft-color={props.createRequest?.draft?.color ?? ''}
        data-cr-draft-location={props.createRequest?.draft?.location ?? ''}
        data-cr-draft-description={props.createRequest?.draft?.description ?? ''}
        data-event-ids={(props.events ?? []).map((e) => e.id).join(',')}
        // #674 C: each event's colorHex, or "-" when the key is absent.
        data-color-hexes={(props.events ?? [])
          .map((e) => ('colorHex' in e ? String(e.colorHex) : '-'))
          .join(',')}
        // Each chip's line from its session plan, or "-" when the key is absent.
        data-subtitles={(props.events ?? [])
          .map((e) => ('subtitle' in e ? String(e.subtitle) : '-'))
          .join('|')}
        // Activity-picker / edit-activity props are gone: drag-create makes a
        // plain event and no chip offers "Edit activity".
        data-has-create-activity-request={String('onCreateActivityRequest' in props)}
        data-has-create-activity-options={String('createActivityOptions' in props)}
        data-has-edit-activity={String('onEventEditActivity' in props)}
      >
        <div data-testid="selection-slot">
          {props.selectionToolbar?.({ selectedEvents: [], marker: 'slot-ctx' })}
        </div>
        {/* Each event's popover extension, rendered the way the chip popover does. */}
        {(props.events ?? []).map((e) => (
          <div key={e.id} data-testid={`popover-extra-${e.id}`}>
            {props.renderEventPopover?.(e)}
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            // The library's all-day shape (ui >=0.50.0): local 00:00 to the
            // next local midnight, exclusive.
            props.onEventCreate?.({
              title: 'Drawn',
              start: '2026-01-05T00:00:00',
              end: '2026-01-06T00:00:00',
              allDay: true,
              color: 'violet',
              location: 'Gym',
              description: 'leg day',
              activityId: 'act-1',
            })
          }
        >
          trigger-create
        </button>
        {/* Minimal create payload → exercises the ?? fallback branches. */}
        <button
          type="button"
          onClick={() =>
            props.onEventCreate?.({
              title: 'y',
              start: '2026-01-06T09:00:00.000Z',
              end: '2026-01-06T10:00:00.000Z',
            })
          }
        >
          trigger-create-min
        </button>
        {/* A day-header click holding Wed 7 Jan, then its clear (#791). */}
        <button type="button" onClick={() => props.onExpandedDayChange?.(new Date(2026, 0, 7))}>
          trigger-header-hold
        </button>
        <button type="button" onClick={() => props.onExpandedDayChange?.(null)}>
          trigger-header-clear
        </button>
        <button type="button" onClick={() => props.onEventDelete?.(STUB_EDIT_LIB_EVENT)}>
          trigger-delete
        </button>
        <button type="button" onClick={() => props.onEventRestore?.(STUB_EDIT_LIB_EVENT)}>
          trigger-restore
        </button>
        <button type="button" onClick={() => props.onEventMove?.(STUB_EDIT_LIB_EVENT)}>
          trigger-move
        </button>
        {/* evt-1 dropped on the next day, a whole day later: another local date in every zone. */}
        <button
          type="button"
          onClick={() =>
            props.onEventMove?.({
              ...STUB_EDIT_LIB_EVENT,
              start: '2026-01-07T09:00:00.000Z',
              end: '2026-01-07T10:00:00.000Z',
            })
          }
        >
          trigger-move-next-day
        </button>
        <button type="button" onClick={() => props.onEventResize?.(STUB_EDIT_LIB_EVENT)}>
          trigger-resize
        </button>
        {/* A Shift drag-create across three days (Mon 5 – Wed 7 Jan 2026, 09:00–10:00
            LOCAL, so the derived rule holds in any host TZ): one onEventCreate per day,
            in one task. */}
        <button
          type="button"
          onClick={() => {
            for (const day of SPAN_DAYS) {
              props.onEventCreate?.({
                title: 'Span',
                start: new Date(2026, 0, day, 9).toISOString(),
                end: new Date(2026, 0, day, 10).toISOString(),
              })
            }
          }}
        >
          trigger-create-span
        </button>
        {/* The same span with the last day starting later: not one rule. */}
        <button
          type="button"
          onClick={() => {
            for (const day of SPAN_DAYS) {
              const hour = day === SPAN_DAYS[2] ? 11 : 9
              props.onEventCreate?.({
                title: 'Span',
                start: new Date(2026, 0, day, hour).toISOString(),
                end: new Date(2026, 0, day, hour + 1).toISOString(),
              })
            }
          }}
        >
          trigger-create-span-mismatched
        </button>
        {/* A group drag of two selected events, then a resize of the first, in one task. */}
        <button
          type="button"
          onClick={() => {
            props.onEventMove?.({
              ...STUB_EDIT_LIB_EVENT,
              start: '2026-01-07T09:00:00.000Z',
              end: '2026-01-07T10:00:00.000Z',
            })
            props.onEventMove?.({
              id: 'evt-done',
              title: 'Done event',
              start: '2026-01-07T11:00:00.000Z',
              end: '2026-01-07T12:00:00.000Z',
            })
            props.onEventResize?.({
              ...STUB_EDIT_LIB_EVENT,
              start: '2026-01-07T09:00:00.000Z',
              end: '2026-01-07T10:30:00.000Z',
            })
          }}
        >
          trigger-group-move
        </button>
        <button
          type="button"
          onClick={() => props.onEventMove?.(props.events!.find((e) => e.id === 'evt-locked')!)}
        >
          trigger-move-fixed
        </button>
        <button
          type="button"
          onClick={() => props.onEventDelete?.(props.events!.find((e) => e.id === 'evt-locked')!)}
        >
          trigger-delete-fixed
        </button>
        {/* Stale-flag cases: the chip's lock toggled, the refresh not landed yet,
            so the library's `locked` disagrees with the stored `fixed`. */}
        <button
          type="button"
          onClick={() =>
            props.onEventDelete?.({
              ...props.events!.find((e) => e.id === 'evt-locked')!,
              locked: false,
            })
          }
        >
          trigger-delete-just-unfixed
        </button>
        <button
          type="button"
          onClick={() => props.onEventDelete?.({ ...STUB_EDIT_LIB_EVENT, locked: true })}
        >
          trigger-delete-just-fixed
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventMove?.({
              ...props.events!.find((e) => e.id === 'evt-locked')!,
              locked: false,
            })
          }
        >
          trigger-move-just-unfixed
        </button>
        <button
          type="button"
          onClick={() => props.onEventMove?.({ ...STUB_EDIT_LIB_EVENT, locked: true })}
        >
          trigger-move-just-fixed
        </button>
        <button type="button" onClick={() => props.onEventEdit?.(STUB_EDIT_LIB_EVENT)}>
          trigger-edit
        </button>
        {/* evt-1 as the grid draws it, timed or all-day like its row. */}
        <button
          type="button"
          onClick={() => props.onEventEdit?.(props.events!.find((e) => e.id === 'evt-1')!)}
        >
          trigger-edit-mapped
        </button>
        {/* evt-1 as its chip is drawn: dropped there, or handed over by the popover. */}
        {(['onEventMove', 'onEventEdit'] as const).map((handler) => (
          <button
            key={handler}
            type="button"
            onClick={() =>
              props[handler]?.({ ...props.events!.find((e) => e.id === 'evt-1')!, ...chipDrawn })
            }
          >
            {`trigger-drawn-${handler}`}
          </button>
        ))}
        {/* An all-day chip's press (#871): the client opens the edit dialog itself. */}
        <button
          type="button"
          onClick={() => props.onEventClick?.(STUB_EDIT_LIB_EVENT, { source: STUB_EDIT_LIB_EVENT })}
        >
          trigger-all-day-chip
        </button>
        <button
          type="button"
          onClick={() => {
            const chip = { ...STUB_EDIT_LIB_EVENT, id: 'evt-locked', locked: true }
            props.onEventClick?.(chip, { source: chip })
          }}
        >
          trigger-all-day-chip-fixed
        </button>
        <button
          type="button"
          onClick={() => {
            const chip = { ...STUB_EDIT_LIB_EVENT, allDay: false }
            props.onEventClick?.(chip, { source: chip })
          }}
        >
          trigger-timed-chip
        </button>
        {/* The library's Shift-press "recurrence select" release (cybond-specs#26). */}
        <button
          type="button"
          onClick={() =>
            props.onEventEdit?.({
              ...STUB_EDIT_LIB_EVENT,
              recurrenceDays: ['Tue', 'Wed'],
              recurrenceFrequency: 'weekly',
            })
          }
        >
          trigger-edit-recurrence
        </button>
        {/* A chip trigger as the library renders it: a Radix PopoverTrigger. */}
        <button
          type="button"
          aria-haspopup="dialog"
          onPointerDown={(e) => chipPressShift.push(e.shiftKey)}
        >
          mock-chip
        </button>
        <button
          type="button"
          onClick={() => props.onEventToggleComplete?.({ ...STUB_EDIT_LIB_EVENT, completed: true })}
        >
          trigger-toggle-complete
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventToggleComplete?.({ ...STUB_EDIT_LIB_EVENT, completed: false })
          }
        >
          trigger-toggle-uncomplete
        </button>
        <button
          type="button"
          onClick={() => props.onEventToggleLock?.({ ...STUB_EDIT_LIB_EVENT, locked: true })}
        >
          trigger-toggle-lock
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventToggleLock?.({ ...STUB_EDIT_LIB_EVENT, id: 'evt-locked', locked: false })
          }
        >
          trigger-toggle-unlock
        </button>
        <button
          type="button"
          onClick={() => props.onEventEdit?.({ ...STUB_EDIT_LIB_EVENT, id: 'evt-locked' })}
        >
          trigger-edit-fixed
        </button>
        {/* The popover's Edit then Save on evt-done, with one field typed over there. */}
        {Object.entries(POPOVER_EDITS).map(([what, edit]) => (
          <button
            key={what}
            type="button"
            onClick={() =>
              props.onEventEdit?.({ ...props.events!.find((e) => e.id === 'evt-done')!, ...edit })
            }
          >
            {`trigger-popover-edit-${what}`}
          </button>
        ))}
        {/* Edits evt-locked exactly as the library delivers it (mapped from props). */}
        <button
          type="button"
          onClick={() => props.onEventEdit?.(props.events!.find((e) => e.id === 'evt-locked')!)}
        >
          trigger-edit-fixed-mapped
        </button>
        <button type="button" onClick={() => props.onCreateRequestDismiss?.()}>
          trigger-create-request-dismiss
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventDuplicate?.({
              id: 'evt-dup',
              title: 'Dup title',
              start: '2026-01-07T14:00:00.000Z',
              end: '2026-01-07T15:00:00.000Z',
              color: 'green',
              location: 'Studio',
              description: 'practice',
            })
          }
        >
          trigger-duplicate
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventDuplicate?.({
              id: 'evt-dup-min',
              title: 'Bare',
              start: '2026-01-08T14:00:00.000Z',
              end: '2026-01-08T15:00:00.000Z',
            })
          }
        >
          trigger-duplicate-min
        </button>
        {/* Duplicate of a stored event, as the library delivers it (mapped from props). */}
        {['evt-src', 'evt-1'].map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => props.onEventDuplicate?.(props.events!.find((e) => e.id === id)!)}
          >
            {`trigger-duplicate-stored-${id}`}
          </button>
        ))}
        <button type="button" onClick={() => props.onDateChange?.(new Date(2026, 5, 7), 'next')}>
          trigger-date-change
        </button>
        <button
          type="button"
          onClick={() =>
            void Promise.resolve(
              props.confirmLockedChange?.({
                action: 'move',
                events: [props.events!.find((e) => e.id === 'evt-locked')!],
              }),
            ).then((ok) => lockedAnswers.push(ok === true))
          }
        >
          trigger-confirm-fixed
        </button>
      </div>
    ),
    MonthCalendarView: (props: MonthCalendarViewProps) => (
      <div
        data-testid="month-calendar-view"
        data-class-name={props.className ?? ''}
        data-date={props.date.toDateString()}
        data-event-count={String(props.events.length)}
        data-evt0-color={props.events[0]?.color ?? ''}
        data-use24h={String(props.use24h ?? '')}
        data-read-only={String(
          props.onEventMove === undefined &&
            props.onEventDelete === undefined &&
            props.onEventEdit === undefined &&
            props.selectionToolbar === undefined,
        )}
        data-selected-ids={
          props.selectedEventIds === undefined ? 'unset' : `[${props.selectedEventIds.join(',')}]`
        }
      >
        <button type="button" onClick={() => props.onDayClick?.(new Date(2026, 0, 9))}>
          trigger-month-day
        </button>
        <button type="button" onClick={() => props.onEventClick?.(props.events[0]!)}>
          trigger-month-event
        </button>
      </div>
    ),
    Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
      <button {...props}>{children}</button>
    ),
    // The phone Days nav's range label is a DatePicker trigger.
    DatePicker: ({
      renderTrigger,
    }: {
      renderTrigger: (context: { label: string; open: boolean }) => React.ReactElement
    }) => renderTrigger({ label: '', open: false }),
    toast: {
      error: (...args: unknown[]) => toastErrorMock(...args),
      info: (...args: unknown[]) => toastInfoMock(...args),
    },
    AlertDialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean
      onOpenChange?: (open: boolean) => void
      children: React.ReactNode
    }) => {
      // Each dialog's Cancel / Action close THAT dialog (the page renders
      // several: the delete confirm, the fixed confirm, the toolbar's own).
      const close = (next: boolean): void => {
        onOpenChangeSpy(next)
        onOpenChange?.(next)
      }
      return open ? (
        <AlertClose.Provider value={close}>
          <div role="alertdialog">{children}</div>
        </AlertClose.Provider>
      ) : null
    },
    AlertDialogContent: ({
      children,
      className,
      onCloseAutoFocus,
    }: {
      children: React.ReactNode
      className?: string
      onCloseAutoFocus?: (event: Event) => void
    }) => {
      // As Radix does once the content leaves the page.
      React.useEffect(
        () => () => onCloseAutoFocus?.(new Event('focus', { cancelable: true })),
        [onCloseAutoFocus],
      )
      return (
        <div data-testid="alert-content" className={className}>
          {children}
        </div>
      )
    },
    AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
    AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
    AlertDialogCancel: ({ children }: { children: React.ReactNode }) => {
      const close = React.useContext(AlertClose)
      return (
        <button type="button" onClick={() => close(false)}>
          {children}
        </button>
      )
    },
    AlertDialogAction: ({
      children,
      onClick,
    }: {
      children: React.ReactNode
      onClick?: React.MouseEventHandler<HTMLButtonElement>
    }) => {
      const close = React.useContext(AlertClose)
      return (
        <button
          type="button"
          onClick={(e) => {
            onClick?.(e)
            close(false)
          }}
        >
          {children}
        </button>
      )
    },
    TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipContent: () => null,
    // A stateful stand-in for the Radix menu: the trigger toggles it, an item
    // fires onSelect and closes it.
    DropdownMenu: ({ children }: { children: React.ReactNode }) => {
      const [open, setOpen] = React.useState(false)
      return <MenuState.Provider value={{ open, setOpen }}>{children}</MenuState.Provider>
    },
    DropdownMenuTrigger: ({
      children,
    }: {
      children: React.ReactElement<React.ComponentProps<'button'>>
    }) => {
      const { open, setOpen } = React.useContext(MenuState)
      return React.cloneElement(children, { 'aria-expanded': open, onClick: () => setOpen(!open) })
    },
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) =>
      React.useContext(MenuState).open ? <div role="menu">{children}</div> : null,
    DropdownMenuItem: ({
      children,
      onSelect,
    }: {
      children: React.ReactNode
      onSelect?: () => void
    }) => {
      const { setOpen } = React.useContext(MenuState)
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onSelect?.()
            setOpen(false)
          }}
        >
          {children}
        </button>
      )
    },
  }
})

vi.mock('@/components/forms/event-form-dialog', async (importOriginal) => ({
  TIME_GAP_ERROR: (await importOriginal<typeof import('@/components/forms/event-form-dialog')>())
    .TIME_GAP_ERROR,
  EventFormDialog: (props: MockEventFormDialogProps) =>
    props.open ? (
      <div
        role="dialog"
        aria-label="event-form"
        data-initial-title={props.initialValues?.title ?? ''}
        data-initial-start={props.initialValues?.startAt ?? ''}
        data-initial-end={props.initialValues?.endAt ?? ''}
        data-initial-all-day={String(props.initialValues?.allDay ?? '')}
        data-initial-color={props.initialValues?.color ?? ''}
        data-initial-location={props.initialValues?.location ?? ''}
        data-initial-description={props.initialValues?.description ?? ''}
        data-initial-visibility={props.initialValues?.visibility ?? ''}
        data-default-visibility={props.defaultVisibility ?? ''}
        data-share-details-by-default={String(props.shareDetailsByDefault ?? '')}
        data-initial-location-visible={String(props.initialValues?.locationVisible ?? '')}
        data-initial-description-visible={String(props.initialValues?.descriptionVisible ?? '')}
        data-use24h={String(props.use24h ?? '')}
        data-mode={props.mode ?? ''}
        data-initial-fixed={String(props.initialValues?.fixed ?? '')}
        data-initial-tracked={String(props.initialValues?.tracked ?? '')}
        data-initial-remind={String(props.initialValues?.remindMinutesBefore ?? '')}
        data-initial-freq={props.initialValues?.recurrence?.freq ?? ''}
        data-initial-weekdays={(props.initialValues?.recurrence?.weekdays ?? []).join(',')}
        data-initial-repeat-on={(props.initialValues?.repeatOn ?? []).join(',')}
        data-initial-details={JSON.stringify(props.initialValues?.details ?? null)}
        data-baseline={JSON.stringify(props.baselineValues ?? null)}
        data-opened-unsaved={String(props.openedUnsaved ?? '')}
        data-show-repeat-on={String(props.showRepeatOn ?? '')}
        data-my-templates={JSON.stringify(props.myTemplates?.map((t) => t.name) ?? null)}
        data-has-save-as-template={String(props.onSaveAsTemplate !== undefined)}
        data-imported={String(props.imported ?? '')}
        data-series-occurrence={String(props.seriesOccurrence ?? '')}
        data-import-linked={String(props.importLinked ?? '')}
        data-offer-keep-private={String(props.offerKeepPrivate ?? '')}
        data-series-link={JSON.stringify(props.seriesLink ?? null)}
      >
        <button type="button" onClick={() => void props.onSaveAsTemplate?.('Kept name')}>
          event-form-save-as-template
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_EDIT_VALUES)}>
          event-form-save
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_UNFIXED_MOVED_VALUES)}>
          event-form-save-unfixed-moved
        </button>
        <button type="button" onClick={() => props.onSubmit(untouchedSubmit(props.initialValues))}>
          event-form-save-untouched
        </button>
        <button
          type="button"
          onClick={() =>
            props.onSubmit({ ...untouchedSubmit(props.initialValues), ...changedValues })
          }
        >
          event-form-save-changed
        </button>
        <button type="button" onClick={() => props.onSubmit(gapSubmit())}>
          event-form-save-gap
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_EDIT_VALUES_MIN)}>
          event-form-save-min
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_RENAMED_VALUES)}>
          event-form-save-renamed
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_RETIMED_VALUES)}>
          event-form-save-retimed
        </button>
        {/* #945: the retime as the real dialog emits it, Fixed switch off. */}
        <button
          type="button"
          onClick={() => props.onSubmit({ ...STUB_RETIMED_VALUES, fixed: false })}
        >
          event-form-save-retimed-unfixed
        </button>
        {/* #945: an untouched save with the Fixed switch turned on. */}
        <button
          type="button"
          onClick={() => props.onSubmit({ ...untouchedSubmit(props.initialValues), fixed: true })}
        >
          event-form-save-fixed
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_REDATED_VALUES)}>
          event-form-save-redated
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_RECURRING_VALUES)}>
          event-form-save-recurring
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_TRACKED_VALUES)}>
          event-form-save-tracked
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_REPEAT_ON_VALUES)}>
          event-form-save-repeat-on
        </button>
        <button type="button" onClick={() => props.onSubmit(STUB_TRACKED_RECURRING_VALUES)}>
          event-form-save-tracked-recurring
        </button>
        {/* A save whose dialog also reports the close (Radix closing after submit). */}
        <button
          type="button"
          onClick={() => {
            props.onSubmit(STUB_EDIT_VALUES)
            props.onOpenChange(false)
          }}
        >
          event-form-save-then-close
        </button>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          event-form-close
        </button>
        <button type="button" onClick={() => props.onOpenChange(true)}>
          event-form-open-noop
        </button>
      </div>
    ) : null,
}))

// ── test fixtures ──────────────────────────────────────────────────────────

const WEEK_START = '2026-01-06'
const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 9, sleep: 17 }))

const EVENTS = [
  {
    id: 'evt-1',
    title: 'Test event',
    start: '2026-01-06T09:00:00.000Z',
    end: '2026-01-06T10:00:00.000Z',
    // Persisted null color must map to the library's 'default' variant.
    color: null,
    allDay: true,
    location: 'Gym',
    description: 'leg day',
    status: 'pending' as const,
    visibility: 'public' as const,
    imported: false,
    locationVisible: true,
    descriptionVisible: false,
    details: [{ id: 'n1', kind: 'note' as const, text: 'Bring chalk', shared: false }],
    // A tracked occurrence with a reminder (cybond-specs#5).
    tracked: true,
    remindMinutesBefore: 10 as const,
  },
  {
    id: 'evt-done',
    title: 'Done event',
    start: '2026-01-06T09:00:00.000Z',
    end: '2026-01-06T10:00:00.000Z',
    color: 'violet',
    status: 'completed' as const,
    visibility: 'private' as const,
    imported: false,
  },
  {
    id: 'evt-locked',
    title: 'Locked event',
    start: '2026-01-06T20:00:00.000Z',
    end: '2026-01-06T21:00:00.000Z',
    status: 'pending' as const,
    fixed: true,
    visibility: 'busy' as const,
    imported: false,
  },
]

// evt-locked's stored time, as a drag of it names the time it was drawn at.
const LOCKED_EVENT_TIME = {
  startAt: '2026-01-06T20:00:00.000Z',
  endAt: '2026-01-06T21:00:00.000Z',
  allDay: false,
}

// evt-1's stored time, as a save that changes it names the time it was typed over.
const TEST_EVENT_TIME = {
  startAt: '2026-01-06T09:00:00.000Z',
  endAt: '2026-01-06T10:00:00.000Z',
  allDay: true,
}
const DONE_EVENT_TIME = { ...TEST_EVENT_TIME, allDay: false }
/** evt-1 as another tab left it: timed where it was all-day. */
const OPENED_TIMED = DONE_EVENT_TIME

function renderClient(events: typeof EVENTS = EVENTS): void {
  render(
    <CalendarClient
      date={WEEK_START}
      events={events}
      wakeHour={9}
      sleepHour={17}
      dayWindows={DAY_WINDOWS}
      use24h={false}
      defaultVisibility="busy"
      shareDetailsByDefault
    />,
  )
}

function resetMocks(): void {
  refreshMock.mockClear()
  replaceMock.mockClear()
  pushMock.mockClear()
  createEventMock.mockClear()
  createEventMock.mockResolvedValue({ data: { id: 'new-evt' } })
  updateEventMock.mockClear()
  updateEventMock.mockResolvedValue({ data: { id: 'evt-1' } })
  deleteEventMock.mockClear()
  deleteEventMock.mockResolvedValue({ data: { success: true } })
  fetchOpenedCountMock.mockReset()
  fetchOpenedCountMock.mockResolvedValue(2)
  createSeriesMock.mockClear()
  createSeriesMock.mockResolvedValue({ data: { id: 'series-1' } })
  createDaySeriesMock.mockClear()
  createDaySeriesMock.mockResolvedValue({ data: { id: 'series-2' } })
  createEventsMock.mockClear()
  createEventsMock.mockResolvedValue({ data: [] })
  moveEventsMock.mockClear()
  moveEventsMock.mockResolvedValue({ data: [] })
  chipDrawn = {}
  updateSeriesOccurrencesMock.mockClear()
  updateSeriesOccurrencesMock.mockResolvedValue({ data: { count: 3 } })
  updateSeriesDayMock.mockClear()
  updateSeriesDayMock.mockResolvedValue({ data: { weekday: 2 } })
  toastErrorMock.mockClear()
  toastInfoMock.mockClear()
  onOpenChangeSpy.mockClear()
  lockedAnswers.length = 0
  toolbar.props = null
}

// ── first-run cue ────────────────────────────────────────────────────────────

describe('CalendarClient — empty calendar cue', () => {
  beforeEach(resetMocks)

  function renderWith(events: typeof EVENTS | [], calendarConnected?: boolean): void {
    render(
      <CalendarClient
        calendarConnected={calendarConnected}
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
  }

  it('with no events, suggests adding an event or habit and links to the Google Calendar setting', () => {
    renderWith([])
    const cue = screen.getByTestId('calendar-empty-cue')
    expect(cue).toHaveTextContent(/event/i)
    expect(cue).toHaveTextContent(/habit/i)
    expect(cue).toHaveTextContent(/Google Calendar/)
    expect(within(cue).getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings?from=calendar#integrations',
    )
  })

  it('with Google Calendar already connected, says the calendar is empty with no connect prompt', () => {
    renderWith([], true)
    const cue = screen.getByTestId('calendar-empty-cue')
    expect(cue).toHaveTextContent('Your calendar is empty. Add an event or a habit.')
    expect(cue).not.toHaveTextContent(/Google|connect|Settings/i)
    expect(within(cue).queryByRole('link')).not.toBeInTheDocument()
  })

  it('keeps the week grid and the Add menu alongside the cue', () => {
    renderWith([])
    expect(screen.getByTestId('week-calendar-view')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
  })

  // The label shows once the header has room for it (53rem); the name is the
  // same word at every width, so the visible text is always in it (WCAG 2.5.3).
  it('spells out Add beside its icon only in the widest header, under one name', () => {
    renderWith([])
    const add = screen.getByRole('button', { name: 'Add' })
    expect(within(add).getByText('Add')).toHaveClass('@max-[53rem]:hidden')
    expect(add).toHaveClass('h-11', 'w-11', '@min-[53rem]:w-auto')
  })

  // #803: the header holds every control, so the cue is the only thing above
  // it: one row, 16px over the header, while the calendar is empty.
  it('sits in its own row above the header, 16px over it, with a decorative icon', () => {
    renderWith([])
    const cue = screen.getByTestId('calendar-empty-cue')
    const row = cue.parentElement!
    expect(row.nextElementSibling).toBe(screen.getByTestId('navigator'))
    expect(row).toHaveClass('mb-4')
    expect(row).not.toContainElement(screen.getByRole('button', { name: 'Add' }))
    expect(cue.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('shows no cue, and no row above the header, once there are events', () => {
    const { container } = render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
    expect(screen.queryByTestId('calendar-empty-cue')).not.toBeInTheDocument()
    // Only the hidden saved line comes before the navigator.
    const line = container.querySelector('[data-saved-announcer]')!
    expect(container.firstElementChild).toBe(line)
    expect(line.nextElementSibling).toBe(screen.getByTestId('navigator'))
  })

  it('renders one live line in the page column, first', () => {
    renderClient()

    // The test container stands in for the column the page puts these in.
    const column = screen.getByTestId('navigator').parentElement!
    const lines = column.querySelectorAll(':scope > [aria-live]')

    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe(column.firstElementChild)
  })
})

// ── toLibraryEvent mapping ───────────────────────────────────────────────────

describe('CalendarClient — event mapping', () => {
  beforeEach(resetMocks)

  it('maps status, color, and passthrough fields onto library events, with no activityId', () => {
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    // evt-1: null color → 'default'; passthrough fields.
    expect(view.dataset.evt0Color).toBe('default')
    expect(view.dataset.evt0AllDay).toBe('true')
    expect(view.dataset.evt0Location).toBe('Gym')
    expect(view.dataset.evt0Description).toBe('leg day')
    expect(view.dataset.evt0Completed).toBe('false')
    expect(view.dataset.evt0Completable).toBe('true')
    expect(view.dataset.evt0HasActivityId).toBe('false')
    // evt-done: truthy color passes through; completed true.
    expect(view.dataset.evt1Color).toBe('violet')
    expect(view.dataset.evt1Completed).toBe('true')
    // evt-locked: persisted `fixed` flag seeded onto the library's `locked`.
    expect(view.dataset.evtLocked).toBe('true')
  })

  // #674 C: an imported event's Google colour, decided on the server (owner's
  // own rows only), reaches the chip; every other event carries no colorHex key.
  it('passes an imported colour through as colorHex, and no key on any other event', () => {
    render(
      <CalendarClient
        date={WEEK_START}
        events={[
          { ...EVENTS[0]!, colorHex: '#0b8043' },
          EVENTS[1]!,
          { ...EVENTS[2]!, colorHex: null },
        ]}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.colorHexes).toBe('#0b8043,-,-')
    // The named colour still rides along: the library paints the hex over it.
    expect(view.dataset.evt0Color).toBe('default')
  })

  it('keeps the phone gutter on the delete confirm dialog', () => {
    renderClient()
    fireEvent.click(screen.getByRole('button', { name: 'trigger-delete' }))
    expect(screen.getByTestId('alert-content')).toHaveClass(...DIALOG_GUTTER_CLASS.split(' '))
  })

  it('names the chip lock for what it does to a fixed event', () => {
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.lockLabel).toBe('Mark fixed')
    expect(view.dataset.unlockLabel).toBe('Unmark fixed')
  })

  it("says Fixed, with the lock, in a fixed event's popover and nowhere else", () => {
    renderClient()
    const fixedExtra = screen.getByTestId('popover-extra-evt-locked')
    const row = within(fixedExtra).getByText(/^Fixed/)
    expect(row.closest('[data-testid="popover-fixed"]')?.querySelector('svg')).toHaveClass(
      'lucide-lock',
    )
    expect(within(screen.getByTestId('popover-extra-evt-done')).queryByText(/Fixed/)).toBeNull()
  })

  // From ui 0.56.0 an all-day chip calls onEventClick, which opens the edit
  // dialog (#871); its behaviour is held against the real library in
  // calendar-client.contract.test.tsx.
  it('threads window/format props and wires onEventClick', () => {
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.hourStart).toBe('9')
    expect(view.dataset.hourCount).toBe('8')
    expect(view.dataset.use24h).toBe('false')
    expect(view.dataset.dayWindowsLength).toBe('7')
    expect(view.dataset.dayWindowsWake0).toBe('9')
    expect(view.dataset.hasEventClick).toBe('true')
  })

  it('wires no activity picker, new-activity request, or Edit activity action', () => {
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.hasCreateActivityOptions).toBe('false')
    expect(view.dataset.hasCreateActivityRequest).toBe('false')
    expect(view.dataset.hasEditActivity).toBe('false')
  })
})

// ── create ───────────────────────────────────────────────────────────────────

describe('CalendarClient — create', () => {
  beforeEach(resetMocks)

  it('persists exactly one plain event via createEvent, with no activity link', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create' }))

    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    // Stored as the day's own local 00:00–23:59 (inlineCreateTimes).
    expect(createEventMock).toHaveBeenCalledWith({
      id: expect.any(String),
      title: 'Drawn',
      startAt: new Date(2026, 0, 5, 0, 0).toISOString(),
      endAt: new Date(2026, 0, 5, 23, 59).toISOString(),
      allDay: true,
      color: 'violet',
      location: 'Gym',
      description: 'leg day',
    })
    expect(refreshMock).toHaveBeenCalled()
  })

  it('names no level on a drag-created event, so the server applies the stored default', async () => {
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="friends"
      />,
    )

    await user.click(screen.getByRole('button', { name: 'trigger-create-min' }))

    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    expect(createEventMock.mock.calls[0]![0]).toHaveProperty('title', 'y')
    expect(createEventMock.mock.calls[0]![0]).not.toHaveProperty('visibility')
  })

  it('maps missing optional create fields to null / allDay:false', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create-min' }))

    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'y',
          allDay: false,
          color: null,
          location: null,
          description: null,
        }),
      ),
    )
  })

  it('toasts on create error and still resyncs', async () => {
    createEventMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create event — calendar restored'),
    )
    expect(refreshMock).toHaveBeenCalled()
  })

  it('saves a Shift drag across days as ONE weekly series on the dragged weekdays', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create-span' }))

    await waitFor(() => expect(createDaySeriesMock).toHaveBeenCalledTimes(1))
    expect(createDaySeriesMock).toHaveBeenCalledWith({
      title: 'Span',
      color: null,
      location: null,
      description: null,
      // Mon–Wed, 09:00 local for an hour, from Monday's start to Wednesday's end of day.
      weekdays: [1, 2, 3],
      startMinutes: 540,
      durationMin: 60,
      anchorStartAt: new Date(2026, 0, 5, 9).toISOString(),
      until: new Date(2026, 0, 7, 23, 59, 59, 999),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    expect(createEventsMock).not.toHaveBeenCalled()
    expect(createEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
  })

  it('bumps the resync token only after the day series has saved', async () => {
    let resolveSave: (value: unknown) => void = () => undefined
    createDaySeriesMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve
      }),
    )
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-create-span' }))
    await waitFor(() => expect(createDaySeriesMock).toHaveBeenCalledTimes(1))
    // Still saving: the library's optimistic chips stay, nothing re-seeds yet.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refreshMock).not.toHaveBeenCalled()
    expect(view.dataset.resyncToken).toBe('0')

    resolveSave({ data: { id: 'series-2' } })

    // Saved: ONE refresh, then ONE bump re-seeds the grid from the series' rows.
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    expect(refreshMock).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(view.dataset.resyncToken).toBe('1')
  })

  it('toasts and still resyncs when the day series fails to save', async () => {
    createDaySeriesMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-create-span' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create events — calendar restored'),
    )
    expect(createEventsMock).not.toHaveBeenCalled()
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('saves a span whose days differ as ONE createEvents call, one event per day', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create-span-mismatched' }))

    await waitFor(() => expect(createEventsMock).toHaveBeenCalledTimes(1))
    const shared = {
      title: 'Span',
      allDay: false,
      color: null,
      location: null,
      description: null,
    }
    expect(createEventsMock).toHaveBeenCalledWith({
      events: (
        [
          [5, 9],
          [6, 9],
          [7, 11],
        ] as const
      ).map(([day, hour]) => ({
        ...shared,
        startAt: new Date(2026, 0, day, hour).toISOString(),
        endAt: new Date(2026, 0, day, hour + 1).toISOString(),
      })),
    })
    expect(createDaySeriesMock).not.toHaveBeenCalled()
    expect(createEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
  })

  it('toasts and still resyncs when the spanned events fail to save', async () => {
    createEventsMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-create-span-mismatched' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create events — calendar restored'),
    )
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })

  it('keeps separate drag-creates separate: one createEvent each', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'trigger-create-min' }))

    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(2))
    expect(createEventsMock).not.toHaveBeenCalled()
  })
})

// ── edit (app-owned EventFormDialog) ──────────────────────────────────────────

describe('CalendarClient — edit persistence', () => {
  beforeEach(resetMocks)

  it('opens the EventFormDialog seeded from the event and persists Save via updateEvent', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))

    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    // Seeded from the event the popover Edit action delivered.
    expect(dialog.dataset.initialTitle).toBe('Test event')
    expect(dialog.dataset.initialStart).toBe('2026-01-06T09:00:00.000Z')
    expect(dialog.dataset.initialLocation).toBe('Gym')
    // visibility is NOT part of the library event — looked up from app `events`
    // state by id (evt-1's persisted visibility is 'public').
    expect(dialog.dataset.initialVisibility).toBe('public')
    expect(dialog.dataset.defaultVisibility).toBe('busy')
    expect(dialog.dataset.mode).toBe('edit')
    // details are not on the library event either — seeded from the persisted row.
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual([
      { id: 'n1', kind: 'note', text: 'Bring chalk', shared: false },
    ])
    // Shared flags are not on the library event either — seeded from the
    // persisted row; the pref seeds blocks added in the dialog (cybond-specs#8).
    expect(dialog.dataset.initialLocationVisible).toBe('true')
    expect(dialog.dataset.initialDescriptionVisible).toBe('false')
    expect(dialog.dataset.shareDetailsByDefault).toBe('true')
    // Tracking and the reminder seed the dialog's Remind me select (cybond-specs#5).
    expect(dialog.dataset.initialTracked).toBe('true')
    expect(dialog.dataset.initialRemind).toBe('10')

    await user.click(screen.getByRole('button', { name: 'event-form-save' }))

    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({
        id: 'evt-1',
        title: 'Edited title',
        startAt: '2026-01-06T09:30:00.000Z',
        endAt: '2026-01-06T10:30:00.000Z',
        allDay: false,
        timeSeen: TEST_EVENT_TIME,
        color: 'violet',
        location: 'Office',
        description: 'notes',
        locationVisible: false,
        descriptionVisible: true,
        details: [{ id: 'n9', kind: 'note', text: 'Edited note', shared: false }],
        detailsSharedChanged: [],
        detailsBase: { opened: ['n1'], edited: [] },
        remindMinutesBefore: 30,
      }),
    )
    expect(refreshMock).toHaveBeenCalled()
    // Dialog closes after submit.
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })

  it('toasts and resyncs when the edit fails to persist', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    renderClient()

    const beforeNode = screen.getByTestId('week-calendar-view')
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not save event — calendar restored'),
    )
    await waitFor(() => expect(beforeNode.dataset.resyncToken).toBe('1'))
    expect(refreshMock).toHaveBeenCalled()
  })

  it('maps omitted optional edit fields to null / allDay:false on Save, unless stored so', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-min' }))

    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({
        id: 'evt-1',
        title: 'Minimal edit',
        startAt: null,
        endAt: null,
        allDay: false,
        timeSeen: TEST_EVENT_TIME,
        location: null,
        description: null,
      }),
    )
    // The dialog sends no details when they were not changed; neither may the
    // save, or an untouched edit would overwrite the stored list.
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('details')
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('locationVisible')
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('descriptionVisible')
    // No Remind me select shown → no lead time sent, so the stored one stays.
    expect(updateEventMock.mock.calls[0]![0]).not.toHaveProperty('remindMinutesBefore')
  })

  it('closing the edit dialog clears it without persisting', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    // The open-noop path (onOpenChange(true)) leaves the dialog open.
    await user.click(screen.getByRole('button', { name: 'event-form-open-noop' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(updateEventMock).not.toHaveBeenCalled()
  })
})

// ── Shift on a chip (cybond-specs#26) ─────────────────────────────────────────
// The library's Shift-press "recurrence select" edits its own copy of the event
// with recurrenceDays and draws phantom copies tied to the first event. The app
// has no such feature: the press is made plain, and anything that still
// arrives is dropped and the grid re-seeded.

describe('CalendarClient — Shift on a chip and edit-dialog cancel', () => {
  beforeEach(() => {
    resetMocks()
    chipPressShift.length = 0
  })

  it('delivers a Shift press on a chip without Shift', () => {
    renderClient()

    fireEvent.pointerDown(screen.getByRole('button', { name: 'mock-chip' }), { shiftKey: true })

    expect(chipPressShift).toEqual([false])
  })

  it('ignores a recurrence edit from the library and re-seeds the grid at once', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-edit-recurrence' }))

    // resyncToken: an immediate bump (no refresh) drops the phantom copies.
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(updateEventMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('re-seeds the grid when the edit dialog closes without saving', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    expect(view.dataset.resyncToken).toBe('0')
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))

    // resyncToken: Cancel reverts the library's optimistic popover edit.
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('bumps the token once for a save whose dialog also reports the close', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-then-close' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    // The refresh path's one bump; no immediate cancel bump on top of it.
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(view.dataset.resyncToken).toBe('1')
  })

  it('still re-seeds on a later Cancel after a save that reported no close', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))

    await waitFor(() => expect(view.dataset.resyncToken).toBe('2'))
  })
})

// ── move / resize ─────────────────────────────────────────────────────────────

describe('CalendarClient — move and resize', () => {
  beforeEach(resetMocks)

  it('persists a move via moveEvents with UTC ISO bounds', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))

    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-1',
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            timeSeen: TEST_EVENT_TIME,
          },
        ],
      }),
    )
    expect(updateEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('wires resize to the same moveEvents path', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-resize' }))
    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-1',
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            timeSeen: TEST_EVENT_TIME,
          },
        ],
      }),
    )
  })

  it('saves a group drag as ONE moveEvents call, one move per id (the last wins)', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-group-move' }))

    await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
    expect(moveEventsMock).toHaveBeenCalledWith({
      moves: [
        {
          id: 'evt-1',
          startAt: '2026-01-07T09:00:00.000Z',
          endAt: '2026-01-07T10:30:00.000Z',
          timeSeen: TEST_EVENT_TIME,
        },
        {
          id: 'evt-done',
          startAt: '2026-01-07T11:00:00.000Z',
          endAt: '2026-01-07T12:00:00.000Z',
          timeSeen: DONE_EVENT_TIME,
        },
      ],
    })
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
  })

  const refusedAs = (id: string, current: EventTime): object => ({
    error: TIME_CHANGED_ELSEWHERE,
    current,
    retimed: [{ id, current }],
  })

  it('sends a group drag once more over a time changed elsewhere, all moves in one call', async () => {
    // Moved an hour earlier elsewhere: the move still sets both clocks.
    const current = {
      ...DONE_EVENT_TIME,
      startAt: '2026-01-06T08:00:00.000Z',
      endAt: '2026-01-06T09:00:00.000Z',
    }
    moveEventsMock.mockResolvedValueOnce(refusedAs('evt-done', current))
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-group-move' }))

    await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(2))
    expect(moveEventsMock).toHaveBeenLastCalledWith({
      moves: [
        expect.objectContaining({ id: 'evt-1', timeSeen: TEST_EVENT_TIME }),
        expect.objectContaining({ id: 'evt-done', timeSeen: current }),
      ],
    })
    expect(toastErrorMock).not.toHaveBeenCalled()
    // It landed where it was dropped.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(toastInfoMock).not.toHaveBeenCalled()
  })

  it('says a group did not all land where it was dropped', async () => {
    // evt-done starts at the clock the drag leaves alone, so it follows the stored one.
    const events = EVENTS.map((event) =>
      event.id === 'evt-done'
        ? { ...event, start: '2026-01-06T11:00:00.000Z', end: '2026-01-06T12:00:00.000Z' }
        : event,
    )
    const current = {
      startAt: '2026-01-06T14:00:00.000Z',
      endAt: '2026-01-06T15:00:00.000Z',
      allDay: false,
    }
    moveEventsMock.mockResolvedValueOnce(refusedAs('evt-done', current))
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )

    await user.click(screen.getByRole('button', { name: 'trigger-group-move' }))

    await waitFor(() =>
      expect(toastInfoMock).toHaveBeenCalledExactlyOnceWith(
        'Saved, but not every event is where you dropped it: a time had changed.',
      ),
    )
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('says nothing moved when one of a group can no longer take the drag', async () => {
    moveEventsMock.mockResolvedValueOnce(refusedAs('evt-1', OPENED_TIMED))
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-group-move' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(NOTHING_MOVED))
    expect(moveEventsMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it.each([
    ['dragged', 'trigger-resize', 'This event has been deleted.'],
    ['group-dragged', 'trigger-group-move', 'Nothing was moved: an event has been deleted.'],
  ])('says an event that is gone has been deleted when %s', async (_name, button, words) => {
    moveEventsMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: button }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(words))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  // A chip with no stored row yet was never there to be deleted.
  it('says only that the move failed for a chip that was never stored', async () => {
    moveEventsMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={[]}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )

    await user.click(screen.getByRole('button', { name: 'trigger-resize' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'Could not reschedule — calendar restored',
      ),
    )
  })

  it('does not resize an event whose All day changed elsewhere, and says what it is now', async () => {
    moveEventsMock.mockResolvedValueOnce(refusedAs('evt-1', OPENED_TIMED))
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-resize' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        timeRefusalText(OPENED_TIMED, 'all-day-changed', false),
      ),
    )
    expect(moveEventsMock).toHaveBeenCalledTimes(1)
  })

  it('says what the time is now when it changed again while the drag was resent', async () => {
    moveEventsMock.mockResolvedValue(refusedAs('evt-1', TEST_EVENT_TIME))
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        timeRefusalText(TEST_EVENT_TIME, 'changed-again', false),
      ),
    )
    expect(moveEventsMock).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  it('allows a stored-fixed event the person already confirmed', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move-fixed' }))

    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-locked',
            startAt: '2026-01-06T20:00:00.000Z',
            endAt: '2026-01-06T21:00:00.000Z',
            timeSeen: LOCKED_EVENT_TIME,
          },
        ],
        allowFixed: true,
      }),
    )
  })

  // The library confirmed on ITS `locked` (toggled at once), not the stored
  // flag: a chip marked fixed moments ago was asked about, so allowFixed goes.
  it('sends allowFixed for a chip the library holds locked before the refresh lands', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move-just-fixed' }))

    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-1',
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            timeSeen: TEST_EVENT_TIME,
          },
        ],
        allowFixed: true,
      }),
    )
  })

  it('sends no allowFixed for a chip just unmarked fixed (the library asked nothing)', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move-just-unfixed' }))

    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-locked',
            startAt: '2026-01-06T20:00:00.000Z',
            endAt: '2026-01-06T21:00:00.000Z',
            timeSeen: LOCKED_EVENT_TIME,
          },
        ],
      }),
    )
  })

  it('toasts and bumps the token in place on reschedule error (no remount)', async () => {
    moveEventsMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    renderClient()

    const beforeNode = screen.getByTestId('week-calendar-view')
    await user.click(screen.getByRole('button', { name: 'trigger-move' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not reschedule — calendar restored'),
    )
    await waitFor(() => expect(beforeNode.dataset.resyncToken).toBe('1'))
    expect(screen.getByTestId('week-calendar-view')).toBe(beforeNode)
    expect(refreshMock).toHaveBeenCalled()
  })
})

// ── complete toggle ───────────────────────────────────────────────────────────

describe('CalendarClient — complete toggle', () => {
  beforeEach(resetMocks)

  it('marks complete via updateEvent status completed (toggled-value direction)', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-complete' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-1', status: 'completed' }),
    )
    expect(refreshMock).toHaveBeenCalled()
  })

  it('marks incomplete via updateEvent status pending', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-uncomplete' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-1', status: 'pending' }),
    )
  })

  it('toasts the complete-direction message on failure', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-complete' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not mark complete'))
  })

  it('toasts the incomplete-direction message on failure', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-uncomplete' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not mark incomplete'))
  })
})

// ── lock toggle (server-truth flip) ──────────────────────────────────────────

// Issue #444: the page marks the events Google still writes with one boolean,
// and the edit dialog gets it so it can say a Google change replaces the edit.
describe('CalendarClient — imported from Google (issue #444)', () => {
  beforeEach(() => {
    resetMocks()
    // The page rendered before the event's start (09:00); only Date is faked so
    // userEvent keeps its real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-06T08:00:00.000Z') })
  })
  afterEach(() => vi.useRealTimers())

  function renderWith(imported: boolean): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS.map((event) => (event.id === 'evt-1' ? { ...event, imported } : event))}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
      />,
    )
  }

  it('tells the edit dialog the event is imported', async () => {
    const user = userEvent.setup()
    renderWith(true)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.imported).toBe('true')
  })

  // #453: the page stayed open while the event started.
  it('drops the note when the event has started by the time the dialog opens', async () => {
    const user = userEvent.setup()
    renderWith(true)
    vi.setSystemTime(new Date('2026-01-06T09:30:00.000Z'))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.imported).not.toBe('true')
  })

  it('tells it nothing of the kind when the flag is false', async () => {
    const user = userEvent.setup()
    renderWith(false)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.imported).not.toBe('true')
  })

  it('passes whether the edited event is written through its own link', async () => {
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS.map((event) =>
          event.id === 'evt-1' ? { ...event, imported: true, importLinked: true } : event,
        )}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
      />,
    )
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.importLinked).toBe('true')
  })

  it('leaves the own-link flag unset when the event has none', async () => {
    const user = userEvent.setup()
    renderWith(true)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.importLinked).not.toBe('true')
  })

  it('reads the flag of the edited event, not of another one', async () => {
    const user = userEvent.setup()
    renderWith(true)
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.imported).not.toBe('true')
  })
})

describe('CalendarClient — fixed edit (cybond-specs#9)', () => {
  beforeEach(resetMocks)

  it('seeds the edit dialog with the persisted fixed flag', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialFixed).toBe('true')
  })

  it('turning Fixed off and moving is ONE updateEvent call with the new time and fixed:false', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-unfixed-moved' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({
      id: 'evt-locked',
      startAt: '2026-01-06T22:00:00.000Z',
      endAt: '2026-01-06T23:00:00.000Z',
      fixed: false,
    })
    // resyncToken: the dialog save goes through refreshAndResync like every
    // server-mutating path, so the calendar re-seeds from the fresh events.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
  })

  function renderWithFixed(fixedRow: Record<string, unknown>): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={[
          {
            id: 'evt-locked',
            title: 'Work',
            status: 'pending' as const,
            visibility: 'private' as const,
            ...fixedRow,
          } as never,
        ]}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="private"
      />,
    )
  }

  async function saveUntouched(): Promise<Record<string, unknown>> {
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    return updateEventMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it('an untouched save of a fixed event with seconds in its stored time sends no time', async () => {
    renderWithFixed({
      start: '2026-01-06T20:00:30.000Z',
      end: '2026-01-06T21:00:45.000Z',
      fixed: true,
    })
    const payload = await saveUntouched()
    expect(payload).toMatchObject({ id: 'evt-locked' })
    expect(payload).not.toHaveProperty('title')
    // Fixed left as seeded is not sent (#945).
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
    expect(payload).not.toHaveProperty('endAt')
    expect(payload).not.toHaveProperty('allDay')
  })

  it('an untouched save of a fixed UTC-midnight all-day event sends no time', async () => {
    renderWithFixed({
      start: '2026-01-06T00:00:00.000Z',
      end: '2026-01-06T23:59:00.000Z',
      allDay: true,
      fixed: true,
    })
    const payload = await saveUntouched()
    expect(payload).toMatchObject({ id: 'evt-locked' })
    expect(payload).not.toHaveProperty('fixed')
    expect(payload).not.toHaveProperty('startAt')
    expect(payload).not.toHaveProperty('endAt')
    expect(payload).not.toHaveProperty('allDay')
  })

  // #139: the dialog has one date, so it cannot show a stored row over a day
  // long; re-sending its re-built time would cut the row short.
  const LONG_ROW = { start: '2026-01-06T20:00:00.000Z', end: '2026-01-08T14:00:00.000Z' }

  it('an untouched save of a row over a day long that is not fixed sends no time (#139)', async () => {
    renderWithFixed({ ...LONG_ROW, fixed: false })
    const payload = await saveUntouched()
    expect(payload).toMatchObject({ id: 'evt-locked' })
    expect(payload).not.toHaveProperty('title')
    for (const key of ['startAt', 'endAt', 'allDay']) {
      expect(payload).not.toHaveProperty(key)
    }
  })

  // #423: a series title stored past the cap fills its occurrences. A save that
  // leaves it as stored sends no title, so the server keeps it and the edit saves.
  it('a save of a row whose stored title is past the cap sends no title (#423)', async () => {
    const user = userEvent.setup()
    renderWithFixed({ ...LONG_ROW, title: 'x'.repeat(250), fixed: false })
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-fixed' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const payload = updateEventMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).toMatchObject({ id: 'evt-locked', fixed: true })
    expect(payload).not.toHaveProperty('title')
  })

  it('a save with a changed title sends it (#423)', async () => {
    const user = userEvent.setup()
    renderWithFixed({ ...LONG_ROW, title: 'x'.repeat(250), fixed: false })
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-retimed' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({ title: 'Test event' })
  })

  it('a retimed save of a row over a day long sends the new time (#139)', async () => {
    const user = userEvent.setup()
    renderWithFixed({ ...LONG_ROW, fixed: false })
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-retimed' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({
      id: 'evt-locked',
      startAt: '2026-01-06T09:30:00.000Z',
      endAt: '2026-01-06T10:30:00.000Z',
      allDay: false,
    })
  })

  it('compares an untouched time with the stored row, not a seed the popover moved (#139)', async () => {
    const user = userEvent.setup()
    renderWithFixed({ ...LONG_ROW, fixed: false })
    // The library hands over its own copy: an all-day 6 Jan, not the stored row.
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toMatchObject({ id: 'evt-locked', allDay: true })
    expect(updateEventMock.mock.calls[0]![0]).toHaveProperty('startAt')
  })
})

// #945: the edit dialog records the `fixed` it opened with. The live row can
// change while it is open (a chip lock landing, another tab), and a save sends
// `fixed` only when the person changed the switch, so a stale `fixed: false`
// never lifts updateEvent's fixed guard.
describe('CalendarClient — a stale edit dialog and Fixed (#945)', () => {
  beforeEach(resetMocks)

  type ClientEvents = React.ComponentProps<typeof CalendarClient>['events']

  function withFixed(id: string, fixed: boolean): ClientEvents {
    return EVENTS.map((e) => (e.id === id ? { ...e, fixed } : e))
  }

  function client(events: ClientEvents): React.JSX.Element {
    return (
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />
    )
  }

  async function savedPayload(): Promise<Record<string, unknown>> {
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    return updateEventMock.mock.calls[0]![0] as Record<string, unknown>
  }

  it("sends a stale dialog's move with no fixed, so a lock set meanwhile refuses it", async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(withFixed('evt-1', false)))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(withFixed('evt-1', true)))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialFixed).toBe('false')
    await user.click(screen.getByRole('button', { name: 'event-form-save-retimed-unfixed' }))

    const payload = await savedPayload()
    expect(payload).toMatchObject({
      id: 'evt-1',
      startAt: '2026-01-06T09:30:00.000Z',
      endAt: '2026-01-06T10:30:00.000Z',
      allDay: false,
    })
    expect(payload).not.toHaveProperty('fixed')
  })

  it('sends a deliberate unfix plus a move as fixed:false with the time', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(EVENTS))
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    rerender(client(withFixed('evt-locked', false)))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-unfixed-moved' }))

    expect(await savedPayload()).toMatchObject({
      id: 'evt-locked',
      startAt: '2026-01-06T22:00:00.000Z',
      endAt: '2026-01-06T23:00:00.000Z',
      fixed: false,
    })
  })

  it('sends a deliberate fix as fixed:true', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(withFixed('evt-1', false)))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(withFixed('evt-1', true)))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-fixed' }))

    expect(await savedPayload()).toMatchObject({ id: 'evt-1', fixed: true })
  })

  it('sends no time and no fixed when a dialog opened fixed is saved untouched', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(EVENTS))
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    // Unfixed in another tab while the dialog showed it fixed.
    rerender(client(withFixed('evt-locked', false)))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialFixed).toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))

    const payload = await savedPayload()
    expect(payload).toMatchObject({ id: 'evt-locked' })
    for (const key of ['startAt', 'endAt', 'allDay', 'fixed']) {
      expect(payload).not.toHaveProperty(key)
    }
  })

  it('seeds the current value when opened after the row was fixed', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(withFixed('evt-1', false)))
    rerender(client(withFixed('evt-1', true)))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialFixed).toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))

    const payload = await savedPayload()
    for (const key of ['startAt', 'endAt', 'allDay', 'fixed']) {
      expect(payload).not.toHaveProperty(key)
    }
  })
})

describe('CalendarClient — lock toggle', () => {
  beforeEach(resetMocks)

  it('fixes a non-fixed row via updateEvent { id, fixed: true }', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-lock' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-1', fixed: true }))
    expect(refreshMock).toHaveBeenCalled()
  })

  it('un-fixes a fixed row via updateEvent { id, fixed: false }', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-unlock' }))
    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith({ id: 'evt-locked', fixed: false }),
    )
  })

  it('toasts and resyncs when the lock update fails', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()
    const beforeNode = screen.getByTestId('week-calendar-view')
    await user.click(screen.getByRole('button', { name: 'trigger-toggle-lock' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not update Fixed — calendar restored'),
    )
    await waitFor(() => expect(beforeNode.dataset.resyncToken).toBe('1'))
  })
})

// ── delete ────────────────────────────────────────────────────────────────────

describe('CalendarClient — delete', () => {
  beforeEach(resetMocks)

  it('deletes via deleteEvent on confirm and bumps the token exactly once', async () => {
    const user = userEvent.setup()
    renderClient()
    const beforeNode = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    expect(await screen.findByText(/delete "Test event"/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    await waitFor(() => expect(beforeNode.dataset.resyncToken).toBe('1'))
    // The confirmed close must NOT add a second immediate bump.
    expect(onOpenChangeSpy).toHaveBeenCalledWith(false)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('cancelling bumps the token immediately with no refresh', async () => {
    const user = userEvent.setup()
    renderClient()
    const beforeNode = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(beforeNode.dataset.resyncToken).toBe('1'))
    expect(refreshMock).not.toHaveBeenCalled()
    expect(deleteEventMock).not.toHaveBeenCalled()
  })

  it('toasts on delete error', async () => {
    deleteEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not delete event'))
  })

  // The library already asked "This is a fixed event" (confirmLockedChange),
  // so a second "Delete event?" would ask twice.
  it('deletes a stored-fixed event at once, with no second dialog', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-delete-fixed' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-locked' }))
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('toasts when the fixed delete fails, and a later cancel still resyncs', async () => {
    deleteEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-delete-fixed' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not delete event'))
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))

    // The immediate path leaves no "confirmed" mark: cancelling the next
    // delete dialog still reverts the library's optimistic delete.
    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(view.dataset.resyncToken).toBe('2'))
  })

  // Unmark fixed, then Delete before the refresh lands: the library saw an
  // unlocked chip and asked nothing, so the page's own confirm must ask.
  it('asks "Delete event" for a chip just unmarked fixed, though stored fixed', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-delete-just-unfixed' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Delete event')).toBeInTheDocument()
    expect(deleteEventMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-locked' }))
  })

  // Mark fixed, then Delete: the library already asked the fixed question.
  it('deletes at once a chip the library holds locked, though stored not fixed', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-delete-just-fixed' }))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
  })
})

// ── fixed-event confirm (cybond-specs#19 + #9) ───────────────────────────────

describe('CalendarClient — fixed-event confirm', () => {
  beforeEach(resetMocks)

  it('asks before the grid changes a fixed event and answers true on Move anyway', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-confirm-fixed' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('This is a fixed event')).toBeInTheDocument()
    expect(within(dialog).getByText('Move "Locked event" anyway?')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Move anyway' }))

    await waitFor(() => expect(lockedAnswers).toEqual([true]))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('answers false when the person cancels', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-confirm-fixed' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    )

    await waitFor(() => expect(lockedAnswers).toEqual([false]))
    expect(updateEventMock).not.toHaveBeenCalled()
  })
})

// ── selection toolbar slot (cybond-specs#19) ────────────────────────────────

describe('CalendarClient — selection toolbar', () => {
  beforeEach(resetMocks)

  it('fills the slot with the toolbar: the slot ctx, the fixed confirm, refreshAndResync', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    // No stored-fixed ids: the toolbar reads each selected event's own `locked`.
    expect(Object.keys(toolbar.props!).sort()).toEqual([
      'confirmFixed',
      'ctx',
      'onChanged',
      'onDeleted',
      'ownDays',
    ])
    expect(toolbar.props!.ctx).toEqual({ selectedEvents: [], marker: 'slot-ctx' })
    expect(typeof toolbar.props!.confirmFixed).toBe('function')

    await user.click(screen.getByRole('button', { name: 'toolbar-changed' }))
    expect(refreshMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })

  it("the toolbar's confirm is the page's one fixed dialog", async () => {
    const user = userEvent.setup()
    renderClient()
    const confirm = toolbar.props!.confirmFixed as (c: unknown) => Promise<boolean>
    let answer: boolean | undefined
    void confirm({ action: 'delete', events: [{ title: 'Locked event' }] }).then((ok) => {
      answer = ok
    })
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(answer).toBe(true))
  })
})

// ── header Add menu ─────────────────────────────────────────────────────────

describe('CalendarClient — header Add menu', () => {
  beforeEach(resetMocks)

  it('folds New event and New habit into one 44px Add menu', async () => {
    const user = userEvent.setup()
    renderClient()
    const add = screen.getByRole('button', { name: 'Add' })

    expect(add).toHaveClass('h-11', 'w-11')
    expect(screen.queryByRole('button', { name: 'New event' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New habit' })).not.toBeInTheDocument()

    await user.click(add)

    const items = within(screen.getByRole('menu')).getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['Event', 'Habit'])
  })

  // #803: the navigator's one-row header ends with the Add menu at every
  // width, so the page draws no toolbar of its own.
  it('hands the navigator its one Add menu and draws no toolbar of its own', () => {
    renderClient()
    const adds = screen.getAllByRole('button', { name: 'Add' })

    expect(adds).toHaveLength(1)
    expect(screen.getByTestId('navigator')).toContainElement(adds[0]!)
    expect(screen.queryByRole('button', { name: 'sleep-toggle' })).not.toBeInTheDocument()
  })
})

// ── Use on /templates/browse ────────────────────────────────────────────────

describe('CalendarClient — opened from an official template', () => {
  const NOW = new Date('2026-01-06T14:22:00.000Z')
  const USE_URL = '/calendar?view=week&template=dumbbell-full-body&date=2026-01-06#top'

  beforeEach(() => {
    resetMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    window.history.replaceState(null, '', USE_URL)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    window.history.replaceState(null, '', '/')
  })

  function clientFor(
    newEventTemplateKey?: string,
    shareDetailsByDefault = false,
  ): React.JSX.Element {
    return (
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault={shareDetailsByDefault}
        newEventTemplateKey={newEventTemplateKey}
      />
    )
  }

  function detailsOf(dialog: HTMLElement): readonly { shared: boolean; kind: string }[] {
    return JSON.parse(dialog.dataset.initialDetails ?? 'null')
  }

  it('opens the new-event form filled in, saves nothing, and drops only its own param', () => {
    render(<React.StrictMode>{clientFor('dumbbell-full-body')}</React.StrictMode>)
    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-mode', 'create')
    expect(dialog).toHaveAttribute('data-initial-title', 'Full-body strength')
    expect(dialog).toHaveAttribute('data-initial-color', 'green')
    expect(dialog).toHaveAttribute('data-initial-all-day', 'false')
    expect(dialog).toHaveAttribute('data-initial-start', '2026-01-06T15:00:00.000Z')
    expect(dialog).toHaveAttribute('data-initial-end', '2026-01-06T15:45:00.000Z')
    expect(detailsOf(dialog).map(({ kind, shared }) => [kind, shared])).toEqual([
      ['checklist', false],
      ['note', false],
    ])
    expect(createEventMock).not.toHaveBeenCalled()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/calendar?view=week&date=2026-01-06#top',
    )
  })

  it('leaves no question mark behind when template was the only param', () => {
    window.history.replaceState(null, '', '/calendar?template=birthday')
    render(clientFor('birthday'))
    expect(window.location.href.endsWith('/calendar')).toBe(true)
  })

  it('opens an all-day template as an all-day event, shared as the account default says', () => {
    window.history.replaceState(null, '', '/calendar?template=birthday')
    render(clientFor('birthday', true))
    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-initial-all-day', 'true')
    expect(dialog).toHaveAttribute('data-initial-start', '2026-01-06T15:00:00.000Z')
    expect(dialog).toHaveAttribute('data-initial-end', '2026-01-06T16:00:00.000Z')
    expect(detailsOf(dialog).every((block) => block.shared)).toBe(true)
  })

  it.each(['finished', 'was skipped'])(
    'waits for a running page transition, which paints above the form, until it %s',
    async (ending) => {
      let settle: () => void = () => {}
      const finished = new Promise<void>((resolve, reject) => {
        settle = ending === 'finished' ? resolve : () => reject(new Error('skipped'))
      })
      Object.assign(document, { activeViewTransition: { finished } })
      try {
        render(<React.StrictMode>{clientFor('dumbbell-full-body')}</React.StrictMode>)
        expect(window.location.search).toBe('?view=week&date=2026-01-06')
        expect(screen.queryByRole('dialog')).toBeNull()
        await act(async () => settle())
        expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
      } finally {
        Reflect.deleteProperty(document, 'activeViewTransition')
      }
    },
  )

  it('opens at once when the browser says no transition is running', () => {
    Object.assign(document, { activeViewTransition: null })
    try {
      render(clientFor('dumbbell-full-body'))
      expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    } finally {
      Reflect.deleteProperty(document, 'activeViewTransition')
    }
  })

  it('stays closed once closed, though the page still hands down the key', async () => {
    const user = userEvent.setup()
    const { rerender, unmount } = render(clientFor('dumbbell-full-body'))
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    rerender(clientFor('dumbbell-full-body'))
    expect(screen.queryByRole('dialog')).toBeNull()
    // Back to a page the router kept from before the param was dropped.
    unmount()
    render(clientFor('dumbbell-full-body'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([undefined, 'no-such-template'])('opens nothing for the key %j', (key) => {
    render(clientFor(key))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['event-form-close', 'event-form-save-min'])(
    'hands focus to the Add button on %s',
    async (button) => {
      const user = userEvent.setup()
      render(clientFor('dumbbell-full-body'))
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus())
    },
  )
})

// ── Opened from a session page's Move link (cybond-specs#2) ─────────────────

describe('CalendarClient — opened on one event', () => {
  beforeEach(() => {
    resetMocks()
    window.history.replaceState(null, '', '/calendar?date=2026-01-06&event=evt-1#top')
  })
  afterEach(() => window.history.replaceState(null, '', '/'))

  function clientFor(openEventId?: string): React.JSX.Element {
    return (
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        openEventId={openEventId}
      />
    )
  }

  it('opens the edit form on that event as stored, writes nothing, and drops only its own param', () => {
    render(<React.StrictMode>{clientFor('evt-1')}</React.StrictMode>)
    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-mode', 'edit')
    expect(dialog).toHaveAttribute('data-initial-title', 'Test event')
    expect(dialog).toHaveAttribute('data-initial-start', '2026-01-06T09:00:00.000Z')
    expect(updateEventMock).not.toHaveBeenCalled()
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      '/calendar?date=2026-01-06#top',
    )
  })

  it('stays closed once closed, and hands focus to the Add button', async () => {
    const user = userEvent.setup()
    const { rerender, unmount } = render(clientFor('evt-1'))
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus())
    rerender(clientFor('evt-1'))
    expect(screen.queryByRole('dialog')).toBeNull()
    unmount()
    render(clientFor('evt-1'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([undefined, 'evt-elsewhere'])('opens nothing for the id %j', (id) => {
    window.history.replaceState(null, '', '/calendar?event=evt-elsewhere')
    render(clientFor(id))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

// ── Add menu: Event ─────────────────────────────────────────────────────────

describe('CalendarClient — Add menu Event', () => {
  beforeEach(resetMocks)
  afterEach(() => vi.useRealTimers())

  it('seeds the dialog with today, the next full hour, and a 1h duration', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-06T14:22:00.000Z'))
    renderClient()

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Event' }))

    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialStart).toBe('2026-01-06T15:00:00.000Z')
    expect(dialog.dataset.initialEnd).toBe('2026-01-06T16:00:00.000Z')
    expect(dialog.dataset.initialAllDay).toBe('false')
    expect(dialog.dataset.mode).toBe('create')
    // No seeded visibility on a fresh create — falls to the account default.
    expect(dialog.dataset.defaultVisibility).toBe('busy')
    // No seeded Shared flags either — the account's shareDetailsByDefault seeds them.
    expect(dialog.dataset.shareDetailsByDefault).toBe('true')
    expect(dialog.dataset.initialLocationVisible).toBe('')
  })

  it('creates an untracked standalone event via createEvent and resyncs on submit', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))

    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith({
        id: expect.any(String),
        title: 'Edited title',
        startAt: '2026-01-06T09:30:00.000Z',
        endAt: '2026-01-06T10:30:00.000Z',
        allDay: false,
        color: 'violet',
        visibility: 'public',
        location: 'Office',
        description: 'notes',
        locationVisible: false,
        descriptionVisible: true,
        tracked: false,
        fixed: false,
        weeklyTarget: null,
        details: [{ id: 'n9', kind: 'note', text: 'Edited note', shared: false }],
        remindMinutesBefore: 30,
      }),
    )
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalled()
    // Absent recurrence → the createEvent path is byte-unchanged; createSeries
    // is never called.
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('maps omitted optional fields to null / allDay:false / untracked on a minimal submit', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-min' }))

    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith({
        id: expect.any(String),
        title: 'Minimal edit',
        startAt: null,
        endAt: null,
        allDay: false,
        color: null,
        location: null,
        description: null,
        tracked: false,
        fixed: false,
        weeklyTarget: null,
      }),
    )
  })

  it('toasts and still resyncs when the event creation fails', async () => {
    createEventMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create event — calendar restored'),
    )
    expect(refreshMock).toHaveBeenCalled()
    expect(screen.queryByText('Event saved.')).not.toBeInTheDocument()
  })

  it('announces a saved event in a region that was already there', async () => {
    const user = userEvent.setup()
    renderClient()
    const region = document.querySelector('[data-saved-announcer]')!
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toHaveTextContent('')

    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(region).toHaveTextContent('Event saved.'))

    // A second save: a new node, so it is read out again.
    const first = region.firstChild
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(region.firstChild).not.toBe(first))
    expect(region).toHaveTextContent(/^Event saved\.$/)
  })

  it('stops saying saved once the selection toolbar has changed events', async () => {
    const user = userEvent.setup()
    renderClient()
    const region = document.querySelector('[data-saved-announcer]')!
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(region.textContent).toBe('Event saved.'))

    act(() => toolbar.props!.onChanged())
    expect(region.textContent).toBe('')
  })

  it('keeps saying what the toolbar deleted when the toolbar reports its change', () => {
    renderClient()
    const region = document.querySelector('[data-saved-announcer]')!

    // The toolbar's own order: the delete, then the change.
    act(() => {
      toolbar.props!.onDeleted(2)
      toolbar.props!.onChanged()
    })
    expect(region.textContent).toBe('Deleted 2 events.')
  })

  it.each(['trigger-move', 'trigger-delete'])(
    'stops saying saved once a later save starts (%s)',
    async (trigger) => {
      const user = userEvent.setup()
      renderClient()
      const region = document.querySelector('[data-saved-announcer]')!
      await user.click(screen.getByRole('button', { name: 'trigger-create' }))
      await waitFor(() => expect(region).toHaveTextContent('Event saved.'))
      // Held open: an answered delete says its own words here.
      let answerDelete: (result: unknown) => void = () => undefined
      deleteEventMock.mockReturnValue(new Promise((resolve) => (answerDelete = resolve)))

      await user.click(screen.getByRole('button', { name: trigger }))
      if (trigger === 'trigger-delete')
        await user.click(await screen.findByRole('button', { name: 'Delete' }))
      // An empty string matches any text, so ask for empty text.
      await waitFor(() => expect(region.textContent).toBe(''))
      // A transition left open would hold back every later test's.
      await act(async () => answerDelete({ data: null }))
    },
  )

  it.each([
    ['one-off', 'trigger-create', createEventMock],
    ['several-day', 'trigger-create-span', createDaySeriesMock],
  ])('stops saying saved once the next %s create starts', async (_kind, trigger, create) => {
    const user = userEvent.setup()
    renderClient()
    const region = document.querySelector('[data-saved-announcer]')!
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(region).toHaveTextContent('Event saved.'))

    create.mockResolvedValueOnce({ error: 'refused' })
    await user.click(screen.getByRole('button', { name: trigger }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(region.textContent).toBe('')
  })

  // The page's column spaces every child but the last: a hidden line placed
  // last would push the calendar taller.
  it('puts the hidden saved line first, before anything that shows', () => {
    renderClient()
    const region = document.querySelector('[data-saved-announcer]')!
    expect(region).toHaveClass('sr-only')
    expect(region.parentElement!.firstElementChild).toBe(region)
  })

  it('says an event repeats and only the one chosen is deleted', async () => {
    const user = userEvent.setup()
    renderClient(EVENTS.map((e) => ({ ...e, seriesId: 'series-1' })))

    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'This event repeats. Only this one is deleted.',
    )
  })

  it('closing the dialog clears it without creating anything', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    // The open-noop path (onOpenChange(true)) leaves the dialog open.
    await user.click(screen.getByRole('button', { name: 'event-form-open-noop' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(createEventMock).not.toHaveBeenCalled()
  })
})

// ── Add menu: Event — Repeat on… (cybond-specs#19) ──────────────────────────

describe('CalendarClient — Add menu Event Repeat on', () => {
  beforeEach(resetMocks)

  function repeatOnInput(day: number): Record<string, unknown> {
    return {
      title: 'Lift',
      startAt: new Date(2026, 0, day, 9, 30).toISOString(),
      endAt: new Date(2026, 0, day, 10, 15).toISOString(),
      allDay: false,
      color: null,
      location: null,
      description: null,
      tracked: false,
      fixed: false,
      weeklyTarget: null,
    }
  }

  it('offers Repeat on in the Add dialog but not in the edit dialog', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    expect(screen.getByRole('dialog', { name: 'event-form' }).dataset.showRepeatOn).toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    expect(screen.getByRole('dialog', { name: 'event-form' }).dataset.showRepeatOn).toBe('')
  })

  it('creates one independent event per picked day in ONE createEvents call', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-repeat-on' }))

    await waitFor(() => expect(createEventsMock).toHaveBeenCalledTimes(1))
    expect(createEventsMock).toHaveBeenCalledWith({
      events: [repeatOnInput(6), repeatOnInput(8), repeatOnInput(10)],
    })
    expect(createEventMock).not.toHaveBeenCalled()
    expect(createSeriesMock).not.toHaveBeenCalled()
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })

  it('toasts and still resyncs when the repeated events fail to save', async () => {
    createEventsMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-repeat-on' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create events — calendar restored'),
    )
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })
})

// ── Add menu: Event — recurrence routing (A7) ───────────────────────────────

describe('CalendarClient — Add menu Event recurrence routing', () => {
  beforeEach(resetMocks)

  it('routes a recurring submit to createSeries with derived local minutes/duration and a local end-of-day until', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-recurring' }))

    await waitFor(() => expect(createSeriesMock).toHaveBeenCalledTimes(1))
    expect(createSeriesMock).toHaveBeenCalledWith({
      id: expect.any(String),
      title: 'Standup',
      description: 'daily sync',
      location: 'Office',
      color: 'blue',
      visibility: 'busy',
      // #798: a series with no tracking value from the form is tracked.
      tracked: true,
      fixed: false,
      weeklyTarget: null,
      details: [
        { id: 'l1', kind: 'link', label: 'Call', url: 'https://meet.example.com', shared: false },
      ],
      freq: 'weekly',
      weekdays: [1, 3, 5],
      startMinutes: 570,
      durationMin: 45,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      anchorStartAt: STUB_RECURRING_VALUES.startAt,
      until: new Date(2026, 8, 30, 23, 59, 59, 999),
    })
    expect(createSeriesMock.mock.calls[0]![0]).not.toHaveProperty('activityId')
    // The one-off path is never touched on a recurring submit.
    expect(createEventMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(refreshMock).toHaveBeenCalled()
    // resyncToken bump (pending-promise ordering) — not the events prop.
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })

  it('toasts and still resyncs (token bump) when the series creation fails', async () => {
    createSeriesMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-recurring' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create series — calendar restored'),
    )
    expect(refreshMock).toHaveBeenCalled()
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })
})

// ── create-request dismiss (still reachable via Duplicate) ──────────────────

describe('CalendarClient — create-request dismiss', () => {
  beforeEach(resetMocks)

  it('clears createRequest and resyncs on dismiss', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    // Open a createRequest via Duplicate — its only path in.
    await user.click(screen.getByRole('button', { name: 'trigger-duplicate' }))
    await waitFor(() => expect(view.dataset.hasCreateRequest).toBe('true'))
    expect(refreshMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'trigger-create-request-dismiss' }))

    await waitFor(() => expect(view.dataset.hasCreateRequest).toBe('false'))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(createEventMock).not.toHaveBeenCalled()
  })
})

// ── duplicate event ───────────────────────────────────────────────────────────

describe('CalendarClient — duplicate event', () => {
  beforeEach(resetMocks)

  it('sets createRequest from the source event bounds and draft fields, with no activity', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-duplicate' }))

    await waitFor(() => expect(view.dataset.hasCreateRequest).toBe('true'))
    expect(view.dataset.crStart).toBe('2026-01-07T14:00:00.000Z')
    expect(view.dataset.crEnd).toBe('2026-01-07T15:00:00.000Z')
    expect(view.dataset.crHasActivity).toBe('false')
    expect(view.dataset.crDraftTitle).toBe('Dup title')
    expect(view.dataset.crDraftColor).toBe('green')
    expect(view.dataset.crDraftLocation).toBe('Studio')
    expect(view.dataset.crDraftDescription).toBe('practice')
    // Duplicate is inert beyond the reopen — no server write, no refresh.
    expect(createEventMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('maps an event with no optional fields to an empty draft', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'trigger-duplicate-min' }))

    await waitFor(() => expect(view.dataset.hasCreateRequest).toBe('true'))
    expect(view.dataset.crDraftTitle).toBe('Bare')
    expect(view.dataset.crDraftColor).toBe('')
    expect(view.dataset.crDraftLocation).toBe('')
    expect(view.dataset.crDraftDescription).toBe('')
  })

  it('re-seeds createRequest to the second source when duplicated again with no dismiss', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    // Duplicate A, then B with NO intervening dismiss — each setCreateRequest is
    // a fresh object literal, so state re-seeds to B (the library's identity
    // check reopens on the new value).
    await user.click(screen.getByRole('button', { name: 'trigger-duplicate' }))
    await waitFor(() => expect(view.dataset.crDraftTitle).toBe('Dup title'))
    expect(view.dataset.crStart).toBe('2026-01-07T14:00:00.000Z')

    await user.click(screen.getByRole('button', { name: 'trigger-duplicate-min' }))
    await waitFor(() => expect(view.dataset.crDraftTitle).toBe('Bare'))
    expect(view.dataset.crStart).toBe('2026-01-08T14:00:00.000Z')
    expect(view.dataset.hasCreateRequest).toBe('true')
  })
})

// ── duplicate keeps the source's sharing ──────────────────────────────────────

describe('CalendarClient — duplicate keeps the source sharing', () => {
  // Differs from the account default ('busy') in the level and in both switches'
  // being sent at all.
  const SOURCE = {
    id: 'evt-src',
    title: 'Source event',
    start: '2026-01-07T14:00:00.000Z',
    end: '2026-01-07T15:00:00.000Z',
    status: 'pending' as const,
    location: 'Studio',
    description: 'practice',
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: true,
    imported: false,
  }
  const SOURCE_SHARING = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
  }
  /** A copy also names its source, so the server caps it at the source's sharing now. */
  const FROM_SOURCE = { ...SOURCE_SHARING, duplicateOf: 'evt-src' }

  beforeEach(() => {
    resetMocks()
    nav.view = 'week'
    nav.anchorDay = 6
    nav.picked = null
    nav.expandedDate = undefined
  })

  afterEach(() => {
    nav.view = 'week'
    nav.anchorDay = 6
  })

  function setup(source: Record<string, unknown> = SOURCE): ReturnType<typeof userEvent.setup> {
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={[...EVENTS, source as typeof SOURCE]}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
    return user
  }

  async function press(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
    await user.click(screen.getByRole('button', { name }))
  }

  /** The input of the `nth` createEvent call (1-based), once it has been made. */
  async function createdOne(nth: number): Promise<Record<string, unknown>> {
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(nth))
    return createEventMock.mock.calls[nth - 1]![0] as Record<string, unknown>
  }

  /** A plain create: the level and both switches are left to the server. */
  function expectDefaults(input: Record<string, unknown>): void {
    expect(input).not.toHaveProperty('visibility')
    expect(input.locationVisible).toBeUndefined()
    expect(input.descriptionVisible).toBeUndefined()
    expect(input).not.toHaveProperty('duplicateOf')
  }

  /** The control for a dropped copy: a fresh duplicate still carries the source's sharing. */
  async function expectNextDuplicateCarries(
    user: ReturnType<typeof userEvent.setup>,
    nth: number,
  ): Promise<void> {
    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-min')
    expect(await createdOne(nth)).toMatchObject(FROM_SOURCE)
  }

  it('creates a one-off copy with the source level and both switches', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject(FROM_SOURCE)
  })

  it('takes each switch from the source it duplicates', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-1')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject({
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: false,
      duplicateOf: 'evt-1',
    })
  })

  it('sends both switches off for a source that leaves them unset', async () => {
    const user = setup({
      ...SOURCE,
      visibility: 'friends',
      locationVisible: undefined,
      descriptionVisible: undefined,
    })

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject({
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: false,
      duplicateOf: 'evt-src',
    })
  })

  it('creates a repeating copy with the source level and both switches', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-span')

    await waitFor(() => expect(createDaySeriesMock).toHaveBeenCalledTimes(1))
    expect(createDaySeriesMock).toHaveBeenCalledWith(expect.objectContaining(FROM_SOURCE))
  })

  it('creates every event of a several-day copy with the source sharing', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-span-mismatched')

    await waitFor(() => expect(createEventsMock).toHaveBeenCalledTimes(1))
    const { events } = createEventsMock.mock.calls[0]![0] as {
      events: readonly Record<string, unknown>[]
    }
    expect(events).toHaveLength(3)
    for (const input of events) expect(input).toMatchObject(FROM_SOURCE)
  })

  it('sends no detail blocks on any create path, even for a source that has them', async () => {
    const user = setup({ ...SOURCE, details: [{ type: 'text', text: 'Warm up first' }] })

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-min')
    expect(await createdOne(1)).not.toHaveProperty('details')

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-span')
    await waitFor(() => expect(createDaySeriesMock).toHaveBeenCalledTimes(1))
    expect(createDaySeriesMock.mock.calls[0]![0]).not.toHaveProperty('details')

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-span-mismatched')
    await waitFor(() => expect(createEventsMock).toHaveBeenCalledTimes(1))
    const { events } = createEventsMock.mock.calls[0]![0] as {
      events: readonly Record<string, unknown>[]
    }
    expect(events).toHaveLength(3)
    for (const input of events) expect(input).not.toHaveProperty('details')
  })

  it('keeps the sharing across a re-render of the same view and date', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'nav-same-place')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject(SOURCE_SHARING)
  })

  it('gives the create after a submitted duplicate the defaults', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-min')
    expect(await createdOne(1)).toMatchObject(SOURCE_SHARING)

    await press(user, 'trigger-create-min')
    expectDefaults(await createdOne(2))
  })

  it('gives the create after a dismissed duplicate the defaults', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-create-request-dismiss')
    await press(user, 'trigger-create-min')

    expectDefaults(await createdOne(1))
    await expectNextDuplicateCarries(user, 2)
  })

  it('replaces the sharing when another event is duplicated', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'trigger-duplicate-stored-evt-1')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject({
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: false,
    })
  })

  it('shares nothing for a source that is not in state, over an earlier duplicate', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    // 'evt-dup' is no stored event.
    await press(user, 'trigger-duplicate')
    await press(user, 'trigger-create-min')

    expect(await createdOne(1)).toMatchObject({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      duplicateOf: 'evt-dup',
    })
    await expectNextDuplicateCarries(user, 2)
  })

  it.each([
    ['the view changes', ['nav-to-day']],
    ['the date changes', ['nav-next-week']],
    ['Month replaces the grid and Week returns', ['nav-to-month', 'nav-to-week']],
  ])('drops the sharing when %s', async (_when, moves) => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    for (const name of moves) await press(user, name)
    await press(user, 'trigger-create-min')

    expectDefaults(await createdOne(1))
    await expectNextDuplicateCarries(user, 2)
  })

  it('leaves the Add menu dialog on the defaults while a duplicate is open', async () => {
    const user = setup()

    await press(user, 'trigger-duplicate-stored-evt-src')
    await press(user, 'Add')
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await press(user, 'event-form-save-min')

    const input = await createdOne(1)
    expect(input.visibility).toBeUndefined()
    expect(input.locationVisible).toBeUndefined()
    expect(input.descriptionVisible).toBeUndefined()
    expect(input).not.toHaveProperty('duplicateOf')
  })
})

// ── Add menu: Habit ─────────────────────────────────────────────────────────
// resyncToken: every New habit submit goes through refreshAndResync(), so the
// assertion is the token bump after the refresh, never the events prop.

describe('CalendarClient — Add menu focus', () => {
  beforeEach(resetMocks)

  // The menu item that opened the dialog is gone when it closes, and the
  // dialog has no trigger of its own: focus goes back to Add, not to <body>.
  for (const item of ['Event', 'Habit']) {
    it(`hands focus back to Add when the ${item} dialog closes`, async () => {
      const user = userEvent.setup()
      renderClient()
      const add = screen.getByRole('button', { name: 'Add' })

      await user.click(add)
      await user.click(screen.getByRole('menuitem', { name: item }))
      screen.getByRole('button', { name: 'event-form-close' }).focus()
      await user.click(screen.getByRole('button', { name: 'event-form-close' }))

      expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
      expect(add).toHaveFocus()
    })
  }

  it('leaves focus alone when the dialog opened from the c shortcut closes', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-create-shortcut' }))
    const close = await screen.findByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(screen.getByRole('button', { name: 'Add' })).not.toHaveFocus()
  })

  it('returns to what had focus when the dialog opened from the c shortcut closes', async () => {
    const user = userEvent.setup()
    renderClient()
    const shortcut = screen.getByRole('button', { name: 'trigger-create-shortcut' })
    await user.click(shortcut)
    const close = await screen.findByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(shortcut).toHaveFocus()
  })
})

describe('CalendarClient — Add menu Habit', () => {
  beforeEach(resetMocks)
  afterEach(() => vi.useRealTimers())

  it('opens a create dialog seeded with tracking on and weekly recurrence on the start day', () => {
    vi.useFakeTimers()
    // 2026-01-07 is a Wednesday in every zone at 12:22 UTC + 1h.
    vi.setSystemTime(new Date('2026-01-07T12:22:00.000Z'))
    renderClient()

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Habit' }))

    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.mode).toBe('create')
    expect(dialog.dataset.initialTracked).toBe('true')
    expect(dialog.dataset.initialFreq).toBe('weekly')
    expect(dialog.dataset.initialWeekdays).toBe(
      String(new Date(dialog.dataset.initialStart!).getDay()),
    )
    expect(dialog.dataset.initialStart).toBe('2026-01-07T13:00:00.000Z')
    expect(dialog.dataset.defaultVisibility).toBe('busy')
  })

  it('creates a tracked series via createSeries and bumps the resync token', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Habit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-tracked-recurring' }))

    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Run',
          tracked: true,
          weeklyTarget: 3,
          freq: 'weekly',
          remindMinutesBefore: 60,
        }),
      ),
    )
    expect(createEventMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await waitFor(() => expect(view.dataset.resyncToken).toBe('1'))
  })

  it('creates a plain one-off event when Repeat was turned off', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Habit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save-tracked' }))

    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Long hike',
          tracked: false,
          weeklyTarget: null,
          remindMinutesBefore: 0,
        }),
      ),
    )
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('closing the dialog creates nothing', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Habit' }))
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))

    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(createSeriesMock).not.toHaveBeenCalled()
    expect(createEventMock).not.toHaveBeenCalled()
  })

  it('no longer offers a New activity button', () => {
    renderClient()
    expect(screen.queryByRole('button', { name: 'New activity' })).not.toBeInTheDocument()
  })
})

describe('CalendarClient — views', () => {
  beforeEach(() => {
    resetMocks()
    nav.view = 'week'
    nav.picked = null
    nav.expandedDate = undefined
    nav.goTo.mockClear()
    nav.openDay.mockClear()
    nav.onExpandedDayChange.mockClear()
    nav.props = null
  })

  it('hands the navigator the URL view and date and the event starts', () => {
    render(
      <CalendarClient
        view="month"
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
      />,
    )
    expect(nav.props).toMatchObject({
      initialView: 'month',
      initialDate: WEEK_START,
      eventStarts: EVENTS.map((e) => e.start),
    })
  })

  // The library draws dayCount days from `date`; the 3-day anchor is the
  // middle day and the Week anchor the window's second day (#754), so both
  // grids start the day before it.
  it.each([
    ['day', '1', 6],
    ['3day', '3', 5],
    ['week', '7', 5],
  ] as const)(
    'draws the %s view as a %s-day grid from 2026-01-0%s, with no library nav',
    (v, n, d) => {
      nav.view = v
      renderClient()
      const view = screen.getByTestId('week-calendar-view')
      expect(view.dataset.dayCount).toBe(n)
      expect(view.dataset.date).toBe(new Date(2026, 0, d).toDateString())
      expect(view.dataset.hideNav).toBe('true')
      expect(screen.queryByTestId('month-calendar-view')).not.toBeInTheDocument()
    },
  )

  it('moves 3 days by their middle day on a library swipe, which reports the grid start', async () => {
    const user = userEvent.setup()
    nav.view = '3day'
    renderClient()
    // The mock reports a grid start of Sun 7 Jun: the 3 days are 7–9 Jun.
    await user.click(screen.getByRole('button', { name: 'trigger-date-change' }))
    expect(nav.goTo).toHaveBeenCalledWith(new Date(2026, 5, 8))
  })

  it.each(['day', '3day', 'week'] as const)(
    'lets a mouse drag-create beside an event in the %s view (hover shrink)',
    (v) => {
      nav.view = v
      renderClient()
      const view = screen.getByTestId('week-calendar-view')
      expect(view.dataset.hoverShrinkCreate).toBe('true')
      expect(view.dataset.hasEventCreate).toBe('true')
    },
  )

  it('keeps the 640px sideways scroller for Week only', () => {
    renderClient()
    expect(screen.getByTestId('week-calendar')).toHaveClass('md:overflow-x-auto')
    cleanupAndRender('3day')
    expect(screen.getByTestId('week-calendar')).not.toHaveClass('md:overflow-x-auto')
  })

  it('moves the range through the navigator on a library nav or swipe, writing no URL itself', async () => {
    const user = userEvent.setup()
    renderClient()
    // The mock reports a Week grid start of Sun 7 Jun: the window's second day is 8 Jun.
    await user.click(screen.getByRole('button', { name: 'trigger-date-change' }))
    expect(nav.goTo).toHaveBeenCalledWith(new Date(2026, 5, 8))
    expect(replaceMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe('0')
  })

  it('draws Month read-only from the same events, mapped as on the grid', () => {
    nav.view = 'month'
    renderClient()
    const month = screen.getByTestId('month-calendar-view')
    expect(month.dataset.date).toBe(new Date(2026, 0, 6).toDateString())
    expect(month.dataset.eventCount).toBe(String(EVENTS.length))
    expect(month.dataset.evt0Color).toBe('default')
    expect(month.dataset.readOnly).toBe('true')
    expect(screen.queryByTestId('week-calendar-view')).not.toBeInTheDocument()
  })

  // cybond-specs#25: Month fills the page's height. The library's grid and
  // week rows take no prop for it, so the region's className reaches them by
  // structure; the rows keep the library's own min height (no squeeze).
  it('lets Month fill the height: the wrapper grows and the week rows share it', () => {
    nav.view = 'month'
    renderClient()
    expect(screen.getByTestId('month-calendar')).toHaveClass('flex', 'grow', 'flex-col')
    const classes = screen.getByTestId('month-calendar-view').dataset.className!.split(' ')
    expect(classes).toEqual(
      expect.arrayContaining([
        'grow',
        '[&>[role=grid]]:flex',
        '[&>[role=grid]]:grow',
        '[&>[role=grid]]:flex-col',
        '[&>[role=grid]>[role=row]:not(:first-child)]:grow',
        '[&>[role=grid]>[role=row]:not(:first-child)]:basis-0',
      ]),
    )
  })

  it.each(['day', '3day', 'week'] as const)('leaves the %s grid at its own height', (v) => {
    nav.view = v
    renderClient()
    expect(screen.getByTestId('week-calendar')).not.toHaveClass('grow')
  })

  // Month has no prop that turns selection off: a controlled, always-empty
  // selection makes its Ctrl/Cmd+click and long-press toggle a no-op.
  it('holds Month selection empty, so nothing there can be selected', () => {
    nav.view = 'month'
    renderClient()
    expect(screen.getByTestId('month-calendar-view').dataset.selectedIds).toBe('[]')
  })

  it("opens Day on a tapped month day, or on a tapped pill's day", async () => {
    const user = userEvent.setup()
    nav.view = 'month'
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-month-day' }))
    expect(nav.openDay).toHaveBeenLastCalledWith(new Date(2026, 0, 9))
    await user.click(screen.getByRole('button', { name: 'trigger-month-event' }))
    expect(nav.openDay).toHaveBeenLastCalledWith(new Date(EVENTS[0]!.start))
  })

  // cybond-specs#27: the picked day's column (or Month cell) is named on a
  // wrapper; globals.css tints it. The grid's props, token included, are untouched.
  it('names no picked column while no day is picked', () => {
    renderClient()
    expect(screen.getByTestId('week-calendar')).not.toHaveAttribute('data-picked-column')
    expect(screen.getByTestId('week-calendar')).not.toHaveAttribute('data-picked-row')
  })

  it.each([
    // The mocked anchor is Tue 6 Jan 2026; its rolling week is Mon 5 – Sun 11
    // Jan (#754) and its 3 days are Mon 5 – Wed 7 Jan.
    ['week', new Date(2026, 0, 8), '3'],
    ['week', new Date(2026, 0, 6), '1'],
    ['week', new Date(2026, 0, 11), '6'],
    ['3day', new Date(2026, 0, 7), '2'],
    ['3day', new Date(2026, 0, 5), '0'],
    ['day', new Date(2026, 0, 6), '0'],
  ] as const)('names the picked day column in the %s view', (v, picked, column) => {
    nav.view = v
    nav.picked = picked
    renderClient()
    const wrapper = screen.getByTestId('week-calendar')
    expect(wrapper).toHaveAttribute('data-picked-column', column)
    expect(wrapper).not.toHaveAttribute('data-picked-row')
    expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe('0')
  })

  it.each([
    // The day after the rolling week, and its Sunday, which no longer starts it.
    ['Mon 12 Jan', new Date(2026, 0, 12)],
    ['Sun 4 Jan', new Date(2026, 0, 4)],
  ])('names no column for a picked day outside the drawn range (%s)', (_label, picked) => {
    nav.picked = picked
    renderClient()
    expect(screen.getByTestId('week-calendar')).not.toHaveAttribute('data-picked-column')
  })

  it("names the picked day's week row and weekday column in Month", () => {
    nav.view = 'month'
    // 1 Jan 2026 is a Thursday, so Thu 8 Jan sits in the grid's second row.
    nav.picked = new Date(2026, 0, 8)
    renderClient()
    const wrapper = screen.getByTestId('month-calendar')
    expect(wrapper).toContainElement(screen.getByTestId('month-calendar-view'))
    expect(wrapper).toHaveAttribute('data-picked-row', '1')
    expect(wrapper).toHaveAttribute('data-picked-column', '4')
  })

  // #762: Today widens today's column; the navigator names the day and the
  // library draws it (Week and 3 days only, which the navigator decides).
  it.each(['week', '3day'] as const)(
    "hands the navigator's widened day to the %s grid, untouched",
    (v) => {
      nav.view = v
      nav.expandedDate = '2026-01-06'
      renderClient()
      const view = screen.getByTestId('week-calendar-view')
      expect(view).toHaveAttribute('data-expanded-date', '2026-01-06')
      expect(view.dataset.resyncToken).toBe('0')
    },
  )

  // #791: the library reports a day-header click's hold (and its end) through
  // onExpandedDayChange; the grid hands each report to the navigator as is.
  it.each(['day', '3day', 'week'] as const)(
    "hands the %s grid's header holds to the navigator",
    async (v) => {
      const user = userEvent.setup()
      nav.view = v
      renderClient()
      await user.click(screen.getByRole('button', { name: 'trigger-header-hold' }))
      expect(nav.onExpandedDayChange).toHaveBeenLastCalledWith(new Date(2026, 0, 7))
      await user.click(screen.getByRole('button', { name: 'trigger-header-clear' }))
      expect(nav.onExpandedDayChange).toHaveBeenLastCalledWith(null)
      expect(nav.onExpandedDayChange).toHaveBeenCalledTimes(2)
    },
  )

  it('widens no column while the navigator names no day', () => {
    renderClient()
    expect(screen.getByTestId('week-calendar-view')).not.toHaveAttribute('data-expanded-date')
  })

  it('names no Month cell while no day is picked', () => {
    nav.view = 'month'
    renderClient()
    expect(screen.getByTestId('month-calendar')).not.toHaveAttribute('data-picked-row')
    expect(screen.getByTestId('month-calendar')).not.toHaveAttribute('data-picked-column')
  })

  it('opens the new event dialog from the c shortcut', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-create-shortcut' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
  })
})

function cleanupAndRender(view: 'day' | '3day' | 'week' | 'month'): void {
  cleanup()
  nav.view = view
  renderClient()
}

// ── sleep toggle ──────────────────────────────────────────────────────────────

describe('CalendarClient — sleep toggle', () => {
  beforeEach(resetMocks)

  // #803: the switch lives in the navigator's header (and its view menu); the
  // page owns the state and hands it down.
  it('hands the navigator the state, off by default, and takes its changes', async () => {
    const user = userEvent.setup()
    renderClient()
    const toggle = screen.getByRole('button', { name: 'nav-sleep-switch' })
    expect(nav.props?.showSleep).toBe(false)
    expect(toggle.dataset.enabled).toBe('false')
    await user.click(toggle)
    expect(nav.props?.showSleep).toBe(true)
    expect(toggle.dataset.enabled).toBe('true')
    await user.click(toggle)
    expect(nav.props?.showSleep).toBe(false)
  })

  it('switches to a full-day grid when sleeping hours are shown', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.sleepEnabled).toBe('false')
    expect(view.dataset.hourStart).toBe('9')

    await user.click(screen.getByRole('button', { name: 'nav-sleep-switch' }))

    expect(view.dataset.sleepEnabled).toBe('true')
    expect(view.dataset.hourStart).toBe('0')
    expect(view.dataset.hourCount).toBe('24')
  })

  // #761: hidden sleeping hours hold the grid to wake..bedtime, so an event
  // in the sleeping hours (Sleep itself included) never stretches it.
  it('holds the grid to its window while the sleeping hours are hidden, and not once shown', async () => {
    const user = userEvent.setup()
    renderClient()
    const view = screen.getByTestId('week-calendar-view')
    expect(view.dataset.fixedWindow).toBe('true')

    await user.click(screen.getByRole('button', { name: 'nav-sleep-switch' }))

    expect(view.dataset.fixedWindow).toBe('false')
  })
})

describe('CalendarClient — session plan on the chip and in the popover', () => {
  beforeEach(resetMocks)

  function renderWithSummaries(sessionSummaries?: Readonly<Record<string, string>>): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        sessionSummaries={sessionSummaries}
      />,
    )
  }

  it('gives the chip of an event with a plan its line, and other chips none', () => {
    renderWithSummaries({ 'evt-1': 'Squat, Push-up, Row +1 more' })
    expect(screen.getByTestId('week-calendar-view').dataset.subtitles).toBe(
      ['Squat, Push-up, Row +1 more', ...EVENTS.slice(1).map(() => '-')].join('|'),
    )
  })

  it('hands the library a changed plan’s line while the events stay the same', () => {
    const client = (line: string): React.JSX.Element => (
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        sessionSummaries={{ 'evt-1': line }}
      />
    )
    const { rerender } = render(client('Squat'))
    rerender(client('Deadlift'))
    expect(screen.getByTestId('week-calendar-view').dataset.subtitles).toMatch(/^Deadlift\|/)
  })

  // The library draws from its own copy, so a changed line shows only once the
  // resync token is bumped: these assert the bump, never the prop alone.
  describe('re-seeding the grid when a plan changes elsewhere', () => {
    const client = (summaries: Readonly<Record<string, string>>): React.JSX.Element => (
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        sessionSummaries={summaries}
      />
    )
    const token = (): string | undefined =>
      screen.getByTestId('week-calendar-view').dataset.resyncToken
    const settled = (): Promise<void> =>
      act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

    it('bumps once for a refresh it did not start, on the same grid', () => {
      const { rerender } = render(client({ 'evt-1': 'Squat' }))
      const grid = screen.getByTestId('week-calendar-view')
      expect(token()).toBe('0')
      rerender(client({ 'evt-1': 'Deadlift' }))
      expect(token()).toBe('1')
      expect(screen.getByTestId('week-calendar-view')).toBe(grid)
    })

    it('leaves the grid alone when a refresh brings the same lines', () => {
      const { rerender } = render(client({ 'evt-1': 'Squat' }))
      rerender(client({ 'evt-1': 'Squat' }))
      expect(token()).toBe('0')
    })

    it('leaves the grid alone when the same lines come back in another order', () => {
      const { rerender } = render(client({ 'evt-1': 'Squat', 'evt-2': 'Row' }))
      rerender(client({ 'evt-2': 'Row', 'evt-1': 'Squat' }))
      expect(token()).toBe('0')
    })

    it('bumps once more when a line changes back', () => {
      const { rerender } = render(client({ 'evt-1': 'Squat' }))
      rerender(client({ 'evt-1': 'Deadlift' }))
      rerender(client({ 'evt-1': 'Squat' }))
      expect(token()).toBe('2')
    })

    it('waits for a save under way, whose own bump brings the line too', async () => {
      let resolveSave: (value: unknown) => void = () => undefined
      createDaySeriesMock.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSave = resolve
        }),
      )
      const user = userEvent.setup()
      const { rerender } = render(client({ 'evt-1': 'Squat' }))
      await user.click(screen.getByRole('button', { name: 'trigger-create-span' }))
      await waitFor(() => expect(createDaySeriesMock).toHaveBeenCalledTimes(1))

      rerender(client({ 'evt-1': 'Deadlift' }))
      await settled()
      // The library's optimistic chips stay on the grid.
      expect(token()).toBe('0')

      resolveSave({ data: { id: 'series-2' } })
      await waitFor(() => expect(token()).toBe('1'))
      await settled()
      expect(token()).toBe('1')
    })

    it('adds no second bump to a refresh of its own that brings a new line', async () => {
      let deliver: () => void = () => undefined
      function Page(): React.JSX.Element {
        const [line, setLine] = React.useState('Squat')
        deliver = () => setLine('Deadlift')
        return client({ 'evt-1': line })
      }
      createDaySeriesMock.mockResolvedValueOnce({ data: { id: 'series-2' } })
      refreshMock.mockImplementationOnce(() => deliver())
      const user = userEvent.setup()
      render(<Page />)
      await user.click(screen.getByRole('button', { name: 'trigger-create-span' }))
      await waitFor(() =>
        expect(screen.getByTestId('week-calendar-view').dataset.subtitles).toMatch(/^Deadlift/),
      )
      await waitFor(() => expect(token()).toBe('1'))
      await settled()
      expect(token()).toBe('1')
    })
  })

  // The column views draw from the library's own copy, as above.
  describe('re-seeding the grid when a refresh brings changed events', () => {
    const client = (events: typeof EVENTS): React.JSX.Element => (
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
      />
    )
    const retitled = (title: string): typeof EVENTS =>
      EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, title } : e))
    const inSeries = (events: typeof EVENTS): typeof EVENTS =>
      events.map((e) => (e.id === 'evt-1' ? { ...e, seriesId: 'series-1' } : e))
    const token = (): string | undefined =>
      screen.getByTestId('week-calendar-view').dataset.resyncToken

    it('bumps once for a new title, on the same grid', () => {
      const { rerender } = render(client(EVENTS))
      const grid = screen.getByTestId('week-calendar-view')
      rerender(client(retitled('Renamed')))
      expect(token()).toBe('1')
      expect(screen.getByTestId('week-calendar-view')).toBe(grid)
    })

    it('leaves the grid alone when the same events come back, in any order', () => {
      const { rerender } = render(client(EVENTS))
      rerender(client(EVENTS.map((e) => ({ ...e }))))
      rerender(client([...EVENTS].reverse()))
      expect(token()).toBe('0')
    })

    it.each(['trigger-edit', 'trigger-delete'])(
      'keeps what %s left unsaved while its dialog is open',
      async (trigger) => {
        const user = userEvent.setup()
        const { rerender } = render(client(EVENTS))
        await user.click(screen.getByRole('button', { name: trigger }))
        rerender(client(retitled('Renamed')))
        expect(token()).toBe('0')
      },
    )

    it('keeps a moved occurrence in place while the series question is open', async () => {
      const user = userEvent.setup()
      const { rerender } = render(client(inSeries(EVENTS)))
      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      expect(screen.getByText('This event repeats')).toBeInTheDocument()
      rerender(client(inSeries(retitled('Renamed'))))
      expect(token()).toBe('0')
      // Answering Cancel puts the chip back, from the rows that arrived.
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(token()).toBe('1')
    })
  })

  it('links to the session of an event with a plan, without repeating the chip line', () => {
    renderWithSummaries({ 'evt-1': 'Squat, Push-up, Row +1 more' })
    const extra = screen.getByTestId('popover-extra-evt-1')
    // The library's own popover already shows the line, under the title.
    expect(extra).toHaveTextContent(/^Open session$/)
    const link = within(extra).getByRole('link', { name: 'Open session' })
    expect(link).toHaveAttribute('href', '/sessions/evt-1')
  })

  it('adds nothing to the popover of an event without a plan', () => {
    renderWithSummaries({ 'evt-1': 'Squat' })
    expect(screen.getByTestId('popover-extra-evt-done')).toBeEmptyDOMElement()
  })

  it('adds nothing when no summaries are passed', () => {
    renderWithSummaries()
    expect(screen.getByTestId('popover-extra-evt-1')).toBeEmptyDOMElement()
  })
})

describe('CalendarClient — detail blocks in the event popover', () => {
  beforeEach(resetMocks)

  it('renders the event’s note, checklist and link read-only after the session block', () => {
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        sessionSummaries={{ 'evt-1': 'Squat' }}
        detailViews={{
          'evt-1': [
            { id: 'n1', kind: 'note', text: 'Bring chalk' },
            {
              id: 'c1',
              kind: 'checklist',
              label: 'Pack',
              items: [{ id: 'i1', text: 'Shoes', done: true }],
            },
            { id: 'l1', kind: 'link', label: 'Route map', url: 'https://maps.example.com' },
          ],
        }}
      />,
    )
    const extra = screen.getByTestId('popover-extra-evt-1')
    expect(extra.textContent).toMatch(/^Open session.*Bring chalk.*Pack.*Shoes/)
    expect(within(extra).getByRole('list', { name: 'Pack' })).toHaveTextContent('Done: Shoes')
    expect(within(extra).getByRole('link', { name: /Route map/ })).toHaveAttribute(
      'href',
      'https://maps.example.com',
    )
    expect(screen.getByTestId('popover-extra-evt-done')).toBeEmptyDOMElement()
  })

  it('shows details alone for an event with no session plan', () => {
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        detailViews={{ 'evt-1': [{ id: 'n1', kind: 'note', text: 'Bring chalk' }] }}
      />,
    )
    const extra = screen.getByTestId('popover-extra-evt-1')
    expect(extra).toHaveTextContent('Bring chalk')
    expect(within(extra).queryByRole('link', { name: 'Open session' })).not.toBeInTheDocument()
  })
})

// ── The series' pattern in words (cybond-specs#46) ──────────────────────────

describe('CalendarClient — the series line in the popover and the edit dialog', () => {
  beforeEach(resetMocks)

  // evt-1 and evt-locked are occurrences of series-1; evt-done is a one-off.
  const OCCURRENCES = EVENTS.map((e) => (e.id === 'evt-done' ? e : { ...e, seriesId: 'series-1' }))
  const SHARING: SeriesPatternLink['sharing'] = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    details: [],
  }
  const SERIES_INFO = {
    'series-1': {
      pattern: 'Every weekday',
      href: '/events?edit=series-1',
      hasVariants: false,
      timeZone: 'UTC',
      times: [],
      sharing: SHARING,
    },
  }

  function renderWithSeries(
    seriesInfo?: Readonly<Record<string, SeriesPatternLink>>,
    events: typeof OCCURRENCES = OCCURRENCES,
  ): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        seriesInfo={seriesInfo}
      />,
    )
  }

  it('says how an occurrence repeats, with a link to its series', () => {
    renderWithSeries(SERIES_INFO)
    const extra = screen.getByTestId('popover-extra-evt-1')
    expect(within(extra).getByTestId('series-pattern')).toHaveTextContent('Repeats · Every weekday')
    expect(within(extra).getByRole('link', { name: 'View series' })).toHaveAttribute(
      'href',
      '/events?edit=series-1',
    )
  })

  it('puts the line under Fixed on a fixed occurrence', () => {
    renderWithSeries(SERIES_INFO)
    const extra = screen.getByTestId('popover-extra-evt-locked')
    expect(extra.textContent).toMatch(/Fixed · can.t be moved.*Repeats · Every weekday/)
  })

  it('adds nothing to a one-off’s popover', () => {
    renderWithSeries(SERIES_INFO)
    expect(screen.getByTestId('popover-extra-evt-done')).toBeEmptyDOMElement()
  })

  it('adds nothing when the series has no words or none are passed', () => {
    renderWithSeries({
      'series-2': {
        pattern: 'Weekends',
        href: '/events?edit=series-2',
        hasVariants: false,
        timeZone: 'UTC',
        times: [],
        sharing: SHARING,
      },
    })
    expect(screen.getByTestId('popover-extra-evt-1')).toBeEmptyDOMElement()
    cleanup()
    renderWithSeries()
    expect(screen.getByTestId('popover-extra-evt-1')).toBeEmptyDOMElement()
  })

  it('hands the line to the edit dialog of an occurrence, and none to a one-off’s', async () => {
    const user = userEvent.setup()
    renderWithSeries(SERIES_INFO)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    expect(await screen.findByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-series-link',
      JSON.stringify(SERIES_INFO['series-1']),
    )
    cleanup()
    renderWithSeries(SERIES_INFO, EVENTS)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    expect(await screen.findByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-series-link',
      'null',
    )
  })
})

// The level and the two Shared switches: a save sends each only when the person
// changed it from what the dialog opened with. The row can be refreshed under
// the open dialog, and what was saved elsewhere since stands.
describe('CalendarClient — the sharing an edit sends', () => {
  beforeEach(resetMocks)

  type ClientEvents = React.ComponentProps<typeof CalendarClient>['events']
  type Shared = Pick<MockEventFormValues, 'visibility' | 'locationVisible' | 'descriptionVisible'>

  const EDIT_QUESTION = 'Save the changes to only this "Test event"'
  const LINE = 'With All in series, also '
  /** evt-1's own sharing, as its dialog opens and reports it untouched. */
  const OPENED = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: false,
  } as const
  /** evt-1 once every part was saved elsewhere. */
  const RESHARED = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: true,
  } as const
  const CHANGES: readonly Shared[] = [
    { visibility: 'private' },
    { locationVisible: false },
    { descriptionVisible: true },
  ]
  const SERIES_INFO: Readonly<Record<string, SeriesPatternLink>> = {
    'series-1': {
      pattern: 'Every day: 1 variant',
      href: '/events?edit=series-1',
      hasVariants: true,
      timeZone: 'UTC',
      times: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, slot: 0, startMinutes: 540 })),
      sharing: { ...RESHARED, details: [] },
    },
  }

  function eventsWith(over: Partial<ClientEvents[number]>): ClientEvents {
    return EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, ...over } : e))
  }

  function client(events: ClientEvents): React.JSX.Element {
    return (
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
        seriesInfo={SERIES_INFO}
      />
    )
  }

  /** What the open dialog reports: what it opened with, evt-1's stored colour, and `change`. */
  function report(change: Partial<MockEventFormValues>): void {
    changedValues = { ...OPENED, color: null, ...change }
  }

  /** Opens evt-1's dialog on `OPENED`, refreshes the row to `now`, and saves `change`. */
  async function saveOver(
    now: Partial<ClientEvents[number]>,
    change: Partial<MockEventFormValues>,
  ): Promise<ReturnType<typeof userEvent.setup>> {
    report(change)
    const user = userEvent.setup()
    const { rerender } = render(client(eventsWith({ ...now, ...OPENED })))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(eventsWith(now)))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))
    return user
  }

  function sharingSent(): unknown {
    const { visibility, locationVisible, descriptionVisible } = updateEventMock.mock
      .lastCall![0] as Shared
    return JSON.parse(JSON.stringify({ visibility, locationVisible, descriptionVisible }))
  }

  it.each([
    ['the row as it opened', OPENED],
    ['the row reshared since', RESHARED],
  ])('a one-off sends none for an untouched level and switches, over %s', async (_name, now) => {
    await saveOver(now, { title: 'Long run' })

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({ id: 'evt-1', title: 'Long run' })
    for (const key of Object.keys(OPENED)) {
      expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty(key)
    }
  })

  // Each change is what the row already holds by now: it is still sent.
  it.each(CHANGES)('a one-off sends %j alone when only that changed', async (change) => {
    await saveOver(RESHARED, change)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sharingSent()).toEqual(change)
  })

  it('keeps showing what it opened with after a refresh', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(eventsWith({})))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(eventsWith(RESHARED)))

    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialVisibility).toBe('public')
    expect(dialog.dataset.initialLocationVisible).toBe('true')
    expect(dialog.dataset.initialDescriptionVisible).toBe('false')
  })

  // The dialog tells an edited list from an untouched one by the list it opened with.
  it('compares the detail blocks with those it opened with after a refresh', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(eventsWith({})))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(eventsWith({ details: [] })))

    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    const opened = EVENTS.find(({ id }) => id === 'evt-1')!.details
    expect(opened).not.toEqual([])
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual(opened)
    expect(JSON.parse(dialog.dataset.baseline!)).toMatchObject({ details: opened })
  })

  it('opens on the current sharing, and sends none of it back', async () => {
    const user = userEvent.setup()
    const { rerender } = render(client(eventsWith({})))
    rerender(client(eventsWith(RESHARED)))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialVisibility).toBe('private')
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sharingSent()).toEqual({})
  })

  // A chip still saving has no row here yet, and a row can come without its
  // switches: the dialog shows the account defaults, so they are what it opened with.
  it.each([
    ['an event with no row yet', 'trigger-edit', [] as ClientEvents],
    ['a row without its switches', 'trigger-edit-fixed', EVENTS as ClientEvents],
  ])('%s is measured against the account defaults', async (_name, trigger, events) => {
    changedValues = { visibility: 'busy', locationVisible: true, descriptionVisible: false }
    const user = userEvent.setup()
    render(client(events))
    await user.click(screen.getByRole('button', { name: trigger }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialVisibility).toBe('busy')
    expect(dialog.dataset.initialLocationVisible).toBe('true')
    expect(dialog.dataset.initialDescriptionVisible).toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-save-changed' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sharingSent()).toEqual({ descriptionVisible: false })
  })

  it('a kept draft still sends its change, and only that, on the second try', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    report({ visibility: 'friends' })
    const user = userEvent.setup()
    const { rerender } = render(client(eventsWith({})))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialVisibility).toBe('friends')

    // The same level saved elsewhere meanwhile, and both switches turned.
    rerender(client(eventsWith({ ...RESHARED, visibility: 'friends' })))
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sharingSent()).toEqual({ visibility: 'friends' })
  })

  it('a kept draft waits for another dialog opened since, then is measured against its own opening', async () => {
    let refuse: (error: Error) => void = () => {}
    updateEventMock.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)))
    report({ descriptionVisible: true })
    const user = userEvent.setup()
    render(client(eventsWith({})))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))
    // evt-locked: another level, and fixed.
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    const other = await screen.findByRole('dialog', { name: 'event-form' })
    refuse(staleBuild())
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBe(other)
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'event-form' }).dataset.initialVisibility).toBe(
        'public',
      ),
    )
    // A dialog of its own: the other event's fields are not carried over to it.
    expect(screen.getByRole('dialog', { name: 'event-form' })).not.toBe(other)
    await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({ id: 'evt-1' })
    expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty('fixed')
    expect(sharingSent()).toEqual({ descriptionVisible: true })
  })

  describe('on a session of a series', () => {
    const SESSION = { ...RESHARED, seriesId: 'series-1' }

    it('an untouched save asks nothing', async () => {
      await saveOver(SESSION, {})

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(sharingSent()).toEqual({})
    })

    it('"This event" sends a new title with no sharing', async () => {
      const user = await saveOver(SESSION, { title: 'Long run' })
      await user.click(await screen.findByRole('button', { name: 'This event' }))

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toMatchObject({ title: 'Long run' })
      expect(sharingSent()).toEqual({})
    })

    it('"All in series" sends a new title with no sharing', async () => {
      const user = await saveOver(SESSION, { title: 'Long run' })
      await user.click(await screen.findByRole('button', { name: 'All in series' }))

      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          fields: { title: 'Long run' },
        }),
      )
    })

    // A weekday holds a title but no sharing, so the choice is there only when none is sent.
    it('"Every Tuesday, 9:00 AM" is offered for a new title, and sends it with no sharing', async () => {
      const user = await saveOver(SESSION, { title: 'Long run' })
      await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

      await waitFor(() =>
        expect(updateSeriesDayMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          title: 'Long run',
          timeSeen: {
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            allDay: true,
          },
        }),
      )
    })

    it.each(CHANGES)('"All in series" sends %j alone when only that changed', async (change) => {
      const user = await saveOver(SESSION, change)
      await user.click(await screen.findByRole('button', { name: 'All in series' }))

      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          fields: change,
        }),
      )
    })

    // The line follows what is sent: the series is stricter than the dialog
    // opened, and a save that sends no level shares nothing more.
    it('the question has no line about private sessions for a new title alone', async () => {
      await saveOver(SESSION, { title: 'Long run' })

      const question = await screen.findByRole('alertdialog')
      expect(question).toHaveTextContent(EDIT_QUESTION)
      expect(question).not.toHaveTextContent(LINE)
    })

    it('the question has the line for a looser level the person picked', async () => {
      await saveOver(SESSION, { visibility: 'friends' })

      const question = await screen.findByRole('alertdialog')
      expect(question).toHaveTextContent(EDIT_QUESTION)
      expect(question).toHaveTextContent(LINE)
    })

    it('a kept draft still sends its change to "All in series" on the second try', async () => {
      updateSeriesOccurrencesMock.mockRejectedValueOnce(staleBuild())
      report({ visibility: 'friends' })
      const user = userEvent.setup()
      const { rerender } = render(client(eventsWith({ seriesId: 'series-1' })))
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))
      await user.click(await screen.findByRole('button', { name: 'All in series' }))
      await findKeptDraft('edit')

      rerender(client(eventsWith({ ...SESSION, visibility: 'friends' })))
      await user.click(screen.getByRole('button', { name: 'event-form-save-untouched' }))
      await user.click(await screen.findByRole('button', { name: 'All in series' }))
      await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesOccurrencesMock).toHaveBeenLastCalledWith({
        eventId: 'evt-1',
        fields: { visibility: 'friends' },
      })
    })
  })
})

// A save sends only what the person changed since the dialog opened. The row can
// be refreshed under the open dialog, and what was saved elsewhere since stands.
describe('CalendarClient — the fields an edit sends', () => {
  beforeEach(resetMocks)

  type ClientEvents = React.ComponentProps<typeof CalendarClient>['events']
  type Row = Partial<ClientEvents[number]>

  const TIME_KEYS = ['startAt', 'endAt', 'allDay'] as const
  // The row as `trigger-edit` hands it over, timed or all-day.
  const ROW: Row = { color: 'blue' }
  const ELSEWHERE: readonly (readonly [string, Row, readonly string[]])[] = [
    ['title', { title: 'Renamed elsewhere' }, ['title']],
    ['day', { start: '2026-01-08T09:00:00.000Z', end: '2026-01-08T10:00:00.000Z' }, TIME_KEYS],
    ['colour', { color: 'violet' }, ['color']],
    ['location', { location: 'Pool' }, ['location']],
    ['description', { description: 'arm day' }, ['description']],
    ['reminder', { remindMinutesBefore: 30 }, ['remindMinutesBefore']],
  ]

  function client(over: Row): React.JSX.Element {
    return (
      <CalendarClient
        date={WEEK_START}
        events={EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, ...ROW, ...over } : e))}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
      />
    )
  }

  it.each(ELSEWHERE)('leaves a %s changed elsewhere alone', async (_name, now, keys) => {
    changedValues = keys.includes('description') ? { title: 'Mine' } : { description: 'Mine' }
    const user = userEvent.setup()
    const { rerender } = render(client({}))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(now))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).toMatchObject(changedValues)
    for (const key of keys) expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty(key)
  })
})

// ── An edit over a row changed elsewhere (#1173) ─────────────────────────────

describe('CalendarClient — an edit over a row changed elsewhere', () => {
  beforeEach(resetMocks)

  type ClientEvents = React.ComponentProps<typeof CalendarClient>['events']
  type Row = Partial<ClientEvents[number]>

  const EDIT_QUESTION = /^Save the changes to only this/
  const SAVE_FAILED = 'Could not save event — calendar restored'
  const KEPT_ONLY = "Kept this session private, but your other changes weren't saved"
  const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone

  // Tuesday 6 January, 9:00 to 10:00 on the viewer's clock.
  const at = (day: number, hour: number, minute = 0): string =>
    new Date(2026, 0, day, hour, minute).toISOString()
  const time = (day: number, from: number, to: number): EventTime => ({
    startAt: at(day, from),
    endAt: at(day, to),
    allDay: false,
  })
  const OPENED = time(6, 9, 10)
  // `retimed` is what the bulk move adds: the events whose time changed.
  const elsewhere = (current: EventTime): object => ({
    error: TIME_CHANGED_ELSEWHERE,
    current,
    retimed: [{ id: 'evt-1', current }],
  })

  const WITH_VARIANTS: Readonly<Record<string, SeriesPatternLink>> = {
    'series-1': {
      pattern: 'Tue, Thu: 1 variant',
      href: '/events?edit=series-1',
      hasVariants: true,
      timeZone: ZONE,
      times: [
        { weekday: 2, slot: 0, startMinutes: 540 },
        { weekday: 4, slot: 0, startMinutes: 540 },
      ],
      sharing: {
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: false,
        details: [],
      },
    },
  }

  function client(over: Row = {}, others: ClientEvents = EVENTS): React.JSX.Element {
    const row = { start: at(6, 9), end: at(6, 10), allDay: false, ...over }
    return (
      <CalendarClient
        date={WEEK_START}
        events={others.map((e) => (e.id === 'evt-1' ? { ...e, ...row } : e))}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        seriesInfo={WITH_VARIANTS}
      />
    )
  }

  interface Opened {
    readonly user: ReturnType<typeof userEvent.setup>
    readonly rerender: (ui: React.ReactNode) => void
  }

  async function open(over: Row = {}): Promise<Opened> {
    const user = userEvent.setup()
    const { rerender } = render(client(over))
    await user.click(screen.getByRole('button', { name: 'trigger-edit-mapped' }))
    return { user, rerender }
  }

  async function save(
    user: Opened['user'],
    change: Partial<MockEventFormValues>,
    scope?: string,
  ): Promise<void> {
    changedValues = change
    await user.click(await screen.findByRole('button', { name: 'event-form-save-changed' }))
    if (scope !== undefined) await user.click(await screen.findByRole('button', { name: scope }))
  }

  const SERIES: Row = { seriesId: 'series-1' }

  describe('the fields of a series save', () => {
    // Every field but the description, and the time, changed elsewhere.
    const NOW: Row = {
      ...SERIES,
      title: 'Renamed elsewhere',
      start: at(6, 14),
      end: at(6, 15),
      color: 'violet',
      location: 'Pool',
      remindMinutesBefore: 30,
      visibility: 'private',
      locationVisible: false,
      details: [],
    }

    it.each([
      [
        'All in series',
        updateSeriesOccurrencesMock,
        { eventId: 'evt-1', fields: { description: 'Mine' } },
      ],
      [
        'Every Tuesday, 9:00 AM',
        updateSeriesDayMock,
        { eventId: 'evt-1', description: 'Mine', timeSeen: OPENED },
      ],
      ['This event', updateEventMock, { id: 'evt-1', description: 'Mine' }],
    ])('"%s" sends only the change', async (scope, action, sent) => {
      const { user, rerender } = await open(SERIES)
      rerender(client(NOW))
      await save(user, { description: 'Mine' }, scope)

      await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
      expect(action.mock.lastCall![0]).toEqual(sent)
    })

    it('asks no question and changes nothing when nothing was typed', async () => {
      const { user, rerender } = await open(SERIES)
      rerender(client(NOW))
      await save(user, {})

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1' })
      expect(screen.queryByText(EDIT_QUESTION)).not.toBeInTheDocument()
    })

    it('still sends only the change after Cancel opens the edit again', async () => {
      const { user, rerender } = await open(SERIES)
      rerender(client(NOW))
      await save(user, { description: 'Mine' }, 'Cancel')
      const dialog = await findKeptDraft('edit')
      expect(dialog.dataset.initialDescription).toBe('Mine')
      expect(JSON.parse(dialog.dataset.baseline!)).toMatchObject({
        title: 'Test event',
        location: 'Gym',
        remindMinutesBefore: 10,
        ...OPENED,
      })
      await save(user, {}, 'All in series')

      await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(1))
      expect(updateSeriesOccurrencesMock.mock.lastCall![0]).toEqual({
        eventId: 'evt-1',
        fields: { description: 'Mine' },
      })
    })
  })

  it('sends the person’s value of a field changed in both places', async () => {
    const { user, rerender } = await open()
    rerender(client({ title: 'Renamed elsewhere', location: 'Pool' }))
    await save(user, { title: 'Mine', location: 'Park' })

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).toEqual({
      id: 'evt-1',
      title: 'Mine',
      location: 'Park',
    })
  })

  it('counts a field changed in the popover as the person’s change', async () => {
    const user = userEvent.setup()
    render(client({ title: 'As stored' }))
    // `trigger-edit` hands over a title and an all-day time that are not the row's.
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-untouched' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({
      title: 'Test event',
      allDay: true,
      timeSeen: OPENED,
    })
  })

  describe('opened on a chip still saving', () => {
    const SAVING = EVENTS.filter((e) => e.id !== 'evt-1')

    it('sends every field, naming no stored time', async () => {
      const user = userEvent.setup()
      render(client({}, SAVING))
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-untouched' }))

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toMatchObject({
        title: 'Test event',
        color: 'blue',
        location: 'Gym',
        description: 'leg day',
        allDay: true,
      })
      expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty('timeSeen')
    })

    it('measures the edit against its row once there is one', async () => {
      const user = userEvent.setup()
      const { rerender } = render(client({}, SAVING))
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      rerender(client({ color: 'blue' }))
      await save(user, { title: 'Mine', ...OPENED })

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toMatchObject({ id: 'evt-1', title: 'Mine' })
      for (const key of ['startAt', 'timeSeen', 'color', 'location']) {
        expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty(key)
      }
    })
  })

  describe('a time changed elsewhere', () => {
    interface Scope {
      readonly row: Row
      readonly scope: string | undefined
      readonly action: typeof updateEventMock
      /** What the call names the event by. */
      readonly id: object
      /** "Every <Weekday>" sends no allDay: its rows stay timed. */
      readonly sent: (time: EventTime) => object
    }
    const whole = (sent: EventTime): object => sent
    // "All in series" never tries again: its own tests are below.
    const SCOPES: readonly (readonly [string, Scope])[] = [
      [
        'a one-off',
        { row: {}, scope: undefined, action: updateEventMock, id: { id: 'evt-1' }, sent: whole },
      ],
      [
        '"This event"',
        {
          row: SERIES,
          scope: 'This event',
          action: updateEventMock,
          id: { id: 'evt-1' },
          sent: whole,
        },
      ],
      [
        '"Every Tuesday"',
        {
          row: SERIES,
          scope: 'Every Tuesday, 9:00 AM',
          action: updateSeriesDayMock,
          id: { eventId: 'evt-1' },
          sent: ({ startAt, endAt }) => ({ startAt, endAt }),
        },
      ],
    ]

    it.each(SCOPES)('%s: puts the new end on the start stored now', async (_name, each) => {
      const { action, id, sent } = each
      const current = time(6, 8, 10)
      action.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(each.row)
      await save(user, { endAt: at(6, 12) }, each.scope)

      await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
      expect(action.mock.calls.map(([input]) => input as object)).toEqual([
        { ...id, ...sent(time(6, 9, 12)), timeSeen: OPENED },
        { ...id, ...sent(time(6, 8, 12)), timeSeen: current },
      ])
      expect(toastErrorMock).not.toHaveBeenCalled()
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    })

    it.each(SCOPES)('%s: opens again when the edit would end first', async (_name, each) => {
      const { action } = each
      const current = time(6, 13, 14)
      action.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(each.row)
      await save(user, { title: 'Mine', endAt: at(6, 12) }, each.scope)

      const dialog = await findKeptDraft('edit')
      expect(action).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The time is now Tue, Jan 6, 1:00 PM - 2:00 PM. ' +
          'Your change would end before it starts.',
      )
      expect(dialog.dataset.initialTitle).toBe('Mine')
      expect(dialog.dataset.initialStart).toBe(current.startAt)
      expect(dialog.dataset.initialEnd).toBe(current.endAt)
      expect(dialog.dataset.openedUnsaved).toBe('true')
      expect(JSON.parse(dialog.dataset.baseline!)).toMatchObject({
        title: 'Test event',
        ...current,
      })
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))

      // The next try is typed over the time the form shows now.
      await save(user, { endAt: at(6, 16) }, each.scope)
      await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
      expect(action.mock.lastCall![0]).toMatchObject({
        ...each.sent(time(6, 13, 16)),
        timeSeen: current,
      })
    })

    it.each(SCOPES)('%s: tries again only once', async (_name, each) => {
      const { action } = each
      action
        .mockResolvedValueOnce(elsewhere(time(6, 8, 10)))
        .mockResolvedValueOnce(elsewhere(time(6, 7, 10)))
      const { user } = await open(each.row)
      await save(user, { endAt: at(6, 12) }, each.scope)

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(SAVE_FAILED))
      expect(action).toHaveBeenCalledTimes(2)
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
      expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    })

    it.each([
      ['the day', time(8, 9, 10), { endAt: at(6, 12) }, time(8, 9, 12)],
      ['the end', time(6, 9, 13), { startAt: at(6, 8) }, time(6, 8, 13)],
      ['the same clock', time(6, 7, 10), { startAt: at(6, 8) }, time(6, 8, 10)],
    ])('keeps %s stored now where the person left it', async (_name, current, typed, saved) => {
      updateEventMock.mockResolvedValueOnce(elsewhere(current))
      const { user, rerender } = await open()
      // The refreshed row changes nothing about what the person typed.
      rerender(client({ start: current.startAt!, end: current.endAt! }))
      await save(user, typed)

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
      expect(updateEventMock.mock.lastCall![0]).toEqual({
        id: 'evt-1',
        ...saved,
        timeSeen: current,
      })
    })

    it('leaves another weekday alone when the event has moved to it', async () => {
      const current = time(8, 9, 10)
      updateSeriesDayMock.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(SERIES)
      await save(user, { endAt: at(6, 12) }, 'Every Tuesday, 9:00 AM')

      const dialog = await findKeptDraft('edit')
      expect(updateSeriesDayMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The event is now Thu, Jan 8, 9:00 AM - 10:00 AM. ' +
          'Nothing was saved. Check the day and save again.',
      )
      // The person's end, on the day the event has now.
      expect(dialog.dataset.initialStart).toBe(at(8, 9))
      expect(dialog.dataset.initialEnd).toBe(at(8, 12))
    })

    it('leaves an event with no time left to the server', async () => {
      const current: EventTime = { startAt: null, endAt: null, allDay: false }
      updateSeriesDayMock.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(SERIES)
      await save(user, { endAt: at(6, 12) }, 'Every Tuesday, 9:00 AM')

      await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesDayMock.mock.lastCall![0]).toEqual({
        eventId: 'evt-1',
        startAt: at(6, 9),
        endAt: at(6, 12),
        timeSeen: current,
      })
    })

    it('records "Keep private" once, and says it stands when the time is refused', async () => {
      const row = { ...SERIES, visibility: 'private' as const, offerKeepPrivate: true }
      const change = { keepPrivate: true, endAt: at(6, 12) }
      updateSeriesDayMock
        .mockResolvedValueOnce(elsewhere(time(6, 8, 10)))
        .mockResolvedValueOnce({ data: { weekday: 2 } })
        .mockResolvedValueOnce(elsewhere(time(6, 13, 14)))
      const { user } = await open(row)
      await save(user, change, 'Every Tuesday, 9:00 AM')
      await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(2))
      expect(updateEventMock).toHaveBeenCalledTimes(1)

      await user.click(screen.getByRole('button', { name: 'trigger-edit-mapped' }))
      await save(user, change, 'Every Tuesday, 9:00 AM')
      const dialog = await findKeptDraft('edit')
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        `${KEPT_ONLY}. The time is now Tue, Jan 6, 1:00 PM - 2:00 PM. ` +
          'Your change would end before it starts.',
      )
      expect(dialog.dataset.offerKeepPrivate).toBe('false')
    })
  })

  // A drag or a popover Save shows on the chip before its row is refreshed, and
  // the dialog opens on the chip: an edit is measured against what it showed.
  describe('opened on a chip drawn ahead of its row', () => {
    type Drawn = Readonly<Record<'start' | 'end', string>>

    const DRAGGED = time(6, 11, 12)
    const drawnAt = ({ startAt, endAt }: EventTime): Drawn => ({ start: startAt!, end: endAt! })

    interface Dragged extends Opened {
      /** Answers the drag's own save. */
      readonly settle: (result: object) => void
    }

    async function dragged(row: Row = {}, to: EventTime = DRAGGED): Promise<Dragged> {
      let settle: (result: object) => void = () => undefined
      moveEventsMock.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
      chipDrawn = drawnAt(to)
      const user = userEvent.setup()
      const { rerender } = render(client(row))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      if (row.seriesId != null) {
        await user.click(await screen.findByRole('button', { name: 'This event' }))
      }
      await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventEdit' }))
      return { user, rerender, settle }
    }

    it.each([
      ['a one-off', {}, undefined, updateEventMock],
      ['"This event"', SERIES, 'This event', updateEventMock],
      ['"All in series"', SERIES, 'All in series', updateSeriesOccurrencesMock],
      ['"Every Tuesday"', SERIES, 'Every Tuesday, 9:00 AM', updateSeriesDayMock],
    ])('%s: a time typed back to the one before the drag is sent', async (...each) => {
      const [, row, scope, action] = each
      const { user, rerender, settle } = await dragged(row)
      const dialog = await screen.findByRole('dialog', { name: 'event-form' })
      expect(dialog.dataset.initialStart).toBe(DRAGGED.startAt)
      expect(JSON.parse(dialog.dataset.baseline!)).toMatchObject(DRAGGED)
      settle({ data: { count: 1 } })
      rerender(client({ ...row, ...drawnAt(DRAGGED) }))
      await save(user, { startAt: OPENED.startAt!, endAt: OPENED.endAt! }, scope)

      await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
      expect(action.mock.lastCall![0]).toMatchObject({
        startAt: OPENED.startAt,
        endAt: OPENED.endAt,
        timeSeen: DRAGGED,
      })
    })

    it.each([
      ['lands', { data: { count: 1 } }],
      ['fails', { error: 'Not found' }],
    ])('sends no time the person left alone when the drag %s', async (_name, result) => {
      const { user, settle } = await dragged()
      const dialog = await screen.findByRole('dialog', { name: 'event-form' })
      expect(dialog.dataset.openedUnsaved).not.toBe('true')
      settle(result)
      await save(user, { title: 'Mine' })

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1', title: 'Mine' })
    })

    // Named for the weekday `timeSeen` is on, never the one the row is leaving.
    it('offers "Every <Weekday>" for the weekday the chip was dragged to', async () => {
      const { user, settle } = await dragged(SERIES, time(8, 9, 10))
      await save(user, { title: 'Mine' }, 'Every Thursday, 9:00 AM')

      settle({ data: { count: 1 } })
      await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(1))
      expect(updateSeriesDayMock.mock.lastCall![0]).toEqual({
        eventId: 'evt-1',
        title: 'Mine',
        timeSeen: time(8, 9, 10),
      })
    })

    it('offers it the same way for a second drag', async () => {
      const { user, settle } = await dragged(SERIES, time(8, 9, 10))
      chipDrawn = drawnAt(time(8, 11, 12))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      await user.click(await screen.findByRole('button', { name: 'Every Thursday, 9:00 AM' }))

      settle({ data: { count: 1 } })
      await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(1))
      expect(updateSeriesDayMock.mock.lastCall![0]).toEqual({
        eventId: 'evt-1',
        startAt: at(8, 11),
        endAt: at(8, 12),
        timeSeen: time(8, 9, 10),
      })
    })

    it('puts a typed time over the row a failed drag left where it was', async () => {
      updateEventMock.mockResolvedValueOnce(elsewhere(OPENED))
      const { user, settle } = await dragged()
      settle({ error: 'Not found' })
      await save(user, { startAt: at(6, 14), endAt: at(6, 15) })

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
      expect(updateEventMock.mock.calls.map(([input]) => input as object)).toEqual([
        { id: 'evt-1', ...time(6, 14, 15), timeSeen: DRAGGED },
        { id: 'evt-1', ...time(6, 14, 15), timeSeen: OPENED },
      ])
    })

    it('sends no field the chip still showed as it was before a refresh', async () => {
      let settle: (result: object) => void = () => undefined
      updateEventMock.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
      const user = userEvent.setup()
      const { rerender } = render(client())
      // A save under way holds the grid's copy back while the rows move on.
      await user.click(screen.getByRole('button', { name: 'trigger-toggle-complete' }))
      chipDrawn = { title: 'Test event', location: 'Gym', color: 'default', ...drawnAt(OPENED) }
      rerender(client({ title: 'Renamed elsewhere', location: 'Pool', ...drawnAt(DRAGGED) }))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventEdit' }))
      settle({ data: {} })
      await save(user, { description: 'Mine' })

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1', description: 'Mine' })
    })

    it('sends what the popover changed once, not again with the next edit', async () => {
      let settle: (result: object) => void = () => undefined
      updateEventMock.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
      const user = userEvent.setup()
      render(client({ color: 'blue' }))
      chipDrawn = {
        title: 'Typed',
        location: undefined,
        description: 'Typed words',
        color: 'green',
        ...drawnAt(DRAGGED),
      }
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventEdit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-untouched' }))
      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toEqual({
        id: 'evt-1',
        title: 'Typed',
        location: null,
        description: 'Typed words',
        color: 'green',
        ...DRAGGED,
        timeSeen: OPENED,
      })

      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventEdit' }))
      settle({ data: {} })
      await save(user, { location: 'Park' })
      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1', location: 'Park' })
    })

    it('measures against the row again once a cancelled drag is drawn back', async () => {
      chipDrawn = drawnAt(DRAGGED)
      const user = userEvent.setup()
      render(client(SERIES))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      await user.click(await screen.findByRole('button', { name: 'Cancel' }))
      await waitFor(() =>
        expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe('1'),
      )
      await user.click(screen.getByRole('button', { name: 'trigger-edit-mapped' }))
      await save(user, {})

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1' })
    })
  })

  // "Every <Weekday>" names the time it saw with every save, so it only ever
  // changes the weekday the question named.
  describe('"Every Tuesday" without a new time', () => {
    const EVERY_TUESDAY = 'Every Tuesday, 9:00 AM'

    it('goes on when the event is still on that weekday', async () => {
      const current = time(6, 13, 14)
      updateSeriesDayMock.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(SERIES)
      await save(user, { title: 'Mine' }, EVERY_TUESDAY)

      await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesDayMock.mock.calls.map(([input]) => input as object)).toEqual([
        { eventId: 'evt-1', title: 'Mine', timeSeen: OPENED },
        { eventId: 'evt-1', title: 'Mine', timeSeen: current },
      ])
      expect(toastErrorMock).not.toHaveBeenCalled()
    })

    it('changes nothing when the event is on another weekday now', async () => {
      const current = time(8, 9, 10)
      updateSeriesDayMock.mockResolvedValueOnce(elsewhere(current))
      const { user } = await open(SERIES)
      await save(user, { title: 'Mine' }, EVERY_TUESDAY)

      const dialog = await findKeptDraft('edit')
      expect(updateSeriesDayMock).toHaveBeenCalledExactlyOnceWith({
        eventId: 'evt-1',
        title: 'Mine',
        timeSeen: OPENED,
      })
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The event is now Thu, Jan 8, 9:00 AM - 10:00 AM. ' +
          'Nothing was saved. Check the day and save again.',
      )
      expect(dialog.dataset.initialTitle).toBe('Mine')
      expect(dialog.dataset.initialStart).toBe(current.startAt)
      expect(dialog.dataset.initialEnd).toBe(current.endAt)
      // Saved again as it stands, only the title is a change.
      await save(user, {}, 'This event')
      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      expect(updateEventMock.mock.lastCall![0]).toEqual({ id: 'evt-1', title: 'Mine' })
    })

    it('changes nothing for a drag either', async () => {
      updateSeriesDayMock.mockResolvedValueOnce(elsewhere(time(8, 9, 10)))
      chipDrawn = { start: at(6, 11), end: at(6, 12) }
      const user = userEvent.setup()
      render(client(SERIES))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      await user.click(await screen.findByRole('button', { name: EVERY_TUESDAY }))

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
      expect(toastErrorMock.mock.lastCall![0]).toMatch(/^The event is now Thu/)
      expect(updateSeriesDayMock).toHaveBeenCalledExactlyOnceWith({
        eventId: 'evt-1',
        startAt: at(6, 11),
        endAt: at(6, 12),
        timeSeen: OPENED,
      })
    })
  })

  // Its shift is counted from the edited event's stored time, so a new time only
  // means what the person typed over the time they saw.
  describe('"All in series" with a time changed elsewhere', () => {
    const CURRENT = time(6, 14, 15)
    const REFUSED =
      'The time is now Tue, Jan 6, 2:00 PM - 3:00 PM, ' +
      'so the series was not changed. Check the time and save again.'

    it('changes nothing and opens again on the time typed, saved from the one stored now', async () => {
      updateSeriesOccurrencesMock.mockResolvedValueOnce(elsewhere(CURRENT))
      const { user } = await open(SERIES)
      await save(user, { title: 'Mine', startAt: at(6, 8), endAt: at(6, 9) }, 'All in series')

      const dialog = await findKeptDraft('edit')
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(REFUSED)
      expect(dialog.dataset.initialTitle).toBe('Mine')
      expect(dialog.dataset.initialStart).toBe(at(6, 8))
      expect(dialog.dataset.initialEnd).toBe(at(6, 9))
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))

      // Saved again as it stands, the typed time goes over the one stored now.
      await save(user, {}, 'All in series')
      await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(2))
      expect(updateSeriesOccurrencesMock.mock.lastCall![0]).toMatchObject({
        eventId: 'evt-1',
        fields: { title: 'Mine' },
        startAt: at(6, 8),
        endAt: at(6, 9),
        timeSeen: CURRENT,
      })
    })

    it('says "Keep private" stands beside it', async () => {
      updateSeriesOccurrencesMock.mockResolvedValueOnce(elsewhere(CURRENT))
      const { user } = await open({ ...SERIES, visibility: 'private', offerKeepPrivate: true })
      await save(user, { keepPrivate: true, startAt: at(6, 8) }, 'All in series')

      const dialog = await findKeptDraft('edit')
      expect(updateEventMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(`${KEPT_ONLY}. ${REFUSED}`)
      expect(dialog.dataset.offerKeepPrivate).toBe('false')
    })

    it('changes nothing for a drag either', async () => {
      updateSeriesOccurrencesMock.mockResolvedValueOnce(elsewhere(CURRENT))
      chipDrawn = { start: at(6, 8), end: at(6, 9) }
      const user = userEvent.setup()
      render(client(SERIES))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      await user.click(await screen.findByRole('button', { name: 'All in series' }))

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(REFUSED))
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledExactlyOnceWith({
        eventId: 'evt-1',
        startAt: at(6, 8),
        endAt: at(6, 9),
        timeSeen: OPENED,
      })
    })
  })

  describe.each([
    ['a one-off', {}],
    ['"This event"', SERIES],
  ] as const)('dragging %s over a time changed elsewhere', (_name, row) => {
    async function drag(drawn: EventTime, current: EventTime): Promise<void> {
      moveEventsMock.mockResolvedValueOnce(elsewhere(current))
      chipDrawn = { start: drawn.startAt!, end: drawn.endAt! }
      const user = userEvent.setup()
      render(client(row))
      await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
      if (row === SERIES)
        await user.click(await screen.findByRole('button', { name: 'This event' }))
      await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    }
    const move = (to: EventTime, timeSeen: EventTime): object => ({
      moves: [{ id: 'evt-1', startAt: to.startAt, endAt: to.endAt, timeSeen }],
    })

    it('puts the edge that was dragged over the time stored now', async () => {
      await drag(time(6, 9, 13), time(6, 8, 10))
      expect(moveEventsMock).toHaveBeenCalledTimes(2)
      expect(moveEventsMock).toHaveBeenNthCalledWith(1, move(time(6, 9, 13), OPENED))
      expect(moveEventsMock).toHaveBeenNthCalledWith(2, move(time(6, 8, 13), time(6, 8, 10)))
      expect(toastErrorMock).not.toHaveBeenCalled()
      expect(toastInfoMock).toHaveBeenCalledExactlyOnceWith(
        'Saved as Tue, Jan 6, 8:00 AM - 1:00 PM: the time had changed.',
      )
    })

    it('puts the day it was dragged to over the time stored now', async () => {
      await drag(time(8, 9, 10), time(6, 14, 16))
      expect(moveEventsMock).toHaveBeenLastCalledWith(move(time(8, 14, 16), time(6, 14, 16)))
      expect(toastErrorMock).not.toHaveBeenCalled()
      expect(toastInfoMock).toHaveBeenCalledExactlyOnceWith(
        'Saved as Thu, Jan 8, 2:00 PM - 4:00 PM: the time had changed.',
      )
    })

    it('says nothing when the drag lands where it was dropped', async () => {
      await drag(time(8, 11, 12), time(6, 8, 9))
      expect(moveEventsMock).toHaveBeenLastCalledWith(move(time(8, 11, 12), time(6, 8, 9)))
      expect(toastInfoMock).not.toHaveBeenCalled()
    })

    it('says so, and changes nothing, when the two do not go together', async () => {
      await drag(time(6, 9, 11), time(6, 14, 16))
      expect(moveEventsMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The time is now Tue, Jan 6, 2:00 PM - 4:00 PM. ' +
          'Your change would end before it starts.',
      )
      expect(toastInfoMock).not.toHaveBeenCalled()
    })
  })

  it('says where an "Every Tuesday" drag landed when that is not the drop', async () => {
    updateSeriesDayMock.mockResolvedValueOnce(elsewhere(time(6, 8, 10)))
    chipDrawn = { start: at(6, 9), end: at(6, 13) }
    const user = userEvent.setup()
    render(client(SERIES))
    await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(toastInfoMock).toHaveBeenCalledExactlyOnceWith(
        'Saved as Tue, Jan 6, 8:00 AM - 1:00 PM: the time had changed.',
      ),
    )
    expect(updateSeriesDayMock).toHaveBeenCalledTimes(2)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('says nothing of a landing for an "Every Tuesday" drag that lands as dropped', async () => {
    chipDrawn = { start: at(6, 9), end: at(6, 13) }
    const user = userEvent.setup()
    render(client(SERIES))
    await user.click(screen.getByRole('button', { name: 'trigger-drawn-onEventMove' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    expect(toastInfoMock).not.toHaveBeenCalled()
  })

  it.each([
    ['one-off', {}, updateEventMock, undefined],
    ['this event', SERIES, updateEventMock, 'This event'],
    ['all in series', SERIES, updateSeriesOccurrencesMock, 'All in series'],
    ['every weekday', SERIES, updateSeriesDayMock, 'Every Tuesday, 9:00 AM'],
  ] as const)('says a %s event has been deleted', async (_name, row, action, scope) => {
    action.mockResolvedValueOnce({ error: 'Not found' })
    const { user } = await open(row)
    await save(user, { title: 'Mine' }, scope)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('This event has been deleted.'),
    )
  })

  it('leaves an edit opened since alone when an earlier save is refused, and opens that one after it', async () => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await save(user, { title: 'Mine', endAt: at(6, 12) })
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('button', { name: 'trigger-popover-edit-title' }))
    const newer = await screen.findByRole('dialog', { name: 'event-form' })
    expect(newer.dataset.initialTitle).toBe('Typed in the popover')
    answer(elsewhere(time(6, 13, 14)))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    expect(toastErrorMock.mock.lastCall![0]).toMatch(/^The time is now Tue/)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    const still = screen.getByRole('dialog', { name: 'event-form' })
    expect(still).toBe(newer)
    expect(still.dataset.initialTitle).toBe('Typed in the popover')

    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    const refused = await screen.findByRole('dialog', { name: 'event-form' })
    expect(refused.dataset.initialTitle).toBe('Mine')
    expect(refused.dataset.initialStart).toBe(at(6, 13))
  })
})

// ── This event / All in series (cybond-specs#26 part 2) ─────────────────────

describe('CalendarClient — This event / All in series', () => {
  beforeEach(resetMocks)

  // evt-1 and evt-locked are occurrences of one series; evt-done is a one-off.
  const SERIES_EVENTS = EVENTS.map((e) =>
    e.id === 'evt-done' ? e : { ...e, seriesId: 'series-1' },
  )

  const MOVE_QUESTION =
    'Move only this "Test event", or this one and every upcoming one in its series?'
  const EDIT_QUESTION =
    'Save the changes to only this "Test event", or to this one and every upcoming one in its series?'

  function renderSeries(): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={SERIES_EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
  }

  function token(): string | undefined {
    return screen.getByTestId('week-calendar-view').dataset.resyncToken
  }

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('asks before saving a move, and "This event" moves only it via moveEvents', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))

    expect(await screen.findByText(MOVE_QUESTION)).toBeInTheDocument()
    await settle()
    expect(moveEventsMock).not.toHaveBeenCalled()
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'This event' }))

    await waitFor(() =>
      expect(moveEventsMock).toHaveBeenCalledWith({
        moves: [
          {
            id: 'evt-1',
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            timeSeen: TEST_EVENT_TIME,
          },
        ],
      }),
    )
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('"All in series" moves it and the upcoming occurrences in one call', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-resize' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        startAt: '2026-01-06T09:00:00.000Z',
        endAt: '2026-01-06T10:00:00.000Z',
        timeSeen: {
          startAt: '2026-01-06T09:00:00.000Z',
          endAt: '2026-01-06T10:00:00.000Z',
          allDay: true,
        },
      }),
    )
    expect(moveEventsMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('sends allowFixed for a series occurrence the library confirmed as fixed', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move-fixed' }))
    await screen.findByText(
      'Move only this "Locked event", or this one and every upcoming one in its series?',
    )
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
        eventId: 'evt-locked',
        startAt: '2026-01-06T20:00:00.000Z',
        endAt: '2026-01-06T21:00:00.000Z',
        allowFixed: true,
        timeSeen: {
          startAt: '2026-01-06T20:00:00.000Z',
          endAt: '2026-01-06T21:00:00.000Z',
          allDay: false,
        },
      }),
    )
  })

  // resyncToken: Cancel undoes the library's optimistic move with an immediate
  // bump and no refresh, since the stored rows never changed.
  it('Cancel saves nothing and re-seeds the grid at once', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    expect(token()).toBe('0')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(token()).toBe('1'))
    await settle()
    expect(moveEventsMock).not.toHaveBeenCalled()
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(token()).toBe('1')
  })

  // resyncToken: the bump waits on the pending call. While the question is open
  // or the series call is in flight the library keeps its optimistic move;
  // only after the call settles does refreshAndResync() refresh and then bump.
  it('bumps the token only after the series call settles', async () => {
    let resolveCall: (value: unknown) => void = () => {}
    updateSeriesOccurrencesMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCall = resolve
      }),
    )
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(1))
    await settle()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(token()).toBe('0')

    resolveCall({ data: { count: 2 } })

    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('toasts and still refreshes and re-seeds when "All in series" fails', async () => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({ error: 'This event is fixed' })
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not reschedule — calendar restored'),
    )
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('names the fixed occurrence when "All in series" is refused for one', async () => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({
      error: 'A fixed event in this series would move — change it individually or unfix it first',
    })
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        'A fixed event in this series would move — change it individually or unfix it first',
      ),
    )
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('shows the retry text when the "All in series" batch failed', async () => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({
      error: "Couldn't update this series' events. Save again to retry.",
    })
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Couldn't update this series' events. Save again to retry.",
      ),
    )
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
  })

  it('says a monthly or yearly series cannot move to another day here', async () => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({
      error:
        'This series repeats monthly or yearly — change its repeat rule on the Events page to move it to another day',
    })
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        'This series repeats monthly or yearly — change its repeat rule on the Events page to move it to another day',
      ),
    )
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('asks nothing for a group drag, even one holding a series occurrence', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-group-move' }))

    await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/every upcoming one in its series/)).not.toBeInTheDocument()
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
  })

  it('asks nothing when moving an event that is not in a series', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))

    await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/every upcoming one in its series/)).not.toBeInTheDocument()
  })

  it('asks after an edit Save, and "This event" saves it via updateEvent as before', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))

    expect(await screen.findByText(EDIT_QUESTION)).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await settle()
    expect(updateEventMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'This event' }))

    await waitFor(() =>
      expect(updateEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'evt-1',
          title: 'Edited title',
          startAt: '2026-01-06T09:30:00.000Z',
          endAt: '2026-01-06T10:30:00.000Z',
        }),
      ),
    )
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('"All in series" sends only what the edit changed, with the new time', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await screen.findByText(EDIT_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    // evt-1 is stored public with no colour, so visibility stays out.
    await waitFor(() =>
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        startAt: '2026-01-06T09:30:00.000Z',
        endAt: '2026-01-06T10:30:00.000Z',
        allDay: false,
        timeSeen: TEST_EVENT_TIME,
        fields: {
          title: 'Edited title',
          color: 'violet',
          location: 'Office',
          description: 'notes',
          locationVisible: false,
          descriptionVisible: true,
          details: [{ id: 'n9', kind: 'note', text: 'Edited note', shared: false }],
          detailsSharedChanged: [],
          detailsBase: { opened: ['n1'], edited: [] },
          remindMinutesBefore: 30,
        },
      }),
    )
    expect(updateEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  // #616 / #615: the dialog lets a series occurrence through with a time typed
  // in a spring-forward gap; only "All in series" can store it (as the rule's
  // typed slot). "This event" would store the instants past the gap, so it is
  // refused like a one-off's gap time.
  describe('a time typed in a spring-forward gap', () => {
    const ORIGINAL_TZ = process.env['TZ']
    beforeEach(() => {
      process.env['TZ'] = 'America/New_York'
    })
    afterEach(() => {
      if (ORIGINAL_TZ === undefined) delete process.env['TZ']
      else process.env['TZ'] = ORIGINAL_TZ
    })

    it("tells the edit dialog it is a series occurrence, and not for a one-off's", async () => {
      const user = userEvent.setup()
      renderSeries()
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      expect(await screen.findByRole('dialog', { name: 'event-form' })).toHaveAttribute(
        'data-series-occurrence',
        'true',
      )
      cleanup()
      renderClient()
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      expect(await screen.findByRole('dialog', { name: 'event-form' })).toHaveAttribute(
        'data-series-occurrence',
        'false',
      )
    })

    it('"All in series" sends the typed slot at the instants generation puts it', async () => {
      const user = userEvent.setup()
      renderSeries()

      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-gap' }))
      await screen.findByText(EDIT_QUESTION)
      await user.click(screen.getByRole('button', { name: 'All in series' }))

      // 02:30 stands at the gap's end, 03:00 EDT (07:00Z), and ends 30 minutes on.
      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          startAt: '2026-03-08T07:00:00.000Z',
          endAt: '2026-03-08T07:30:00.000Z',
          allDay: false,
          timeSeen: TEST_EVENT_TIME,
          wallClockSlot: { startMinutes: 150, durationMin: 30 },
        }),
      )
      expect(updateEventMock).not.toHaveBeenCalled()
      await waitFor(() => expect(token()).toBe('1'))
    })

    it('"This event" refuses the gap time, stores nothing and opens the edit again', async () => {
      const user = userEvent.setup()
      renderSeries()

      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-gap' }))
      await screen.findByText(EDIT_QUESTION)
      await user.click(screen.getByRole('button', { name: 'This event' }))

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith("This time doesn't exist on this day."),
      )
      await waitFor(() => expect(token()).toBe('1'))
      await settle()
      expect(updateEventMock).not.toHaveBeenCalled()
      expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
      expect(refreshMock).not.toHaveBeenCalled()
      expect(token()).toBe('1')
      await findKeptDraft('edit')
    })
  })

  it('sends a fields-only edit without a time', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-min' }))
    await screen.findByText(EDIT_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        fields: { title: 'Minimal edit', location: null, description: null },
      }),
    )
  })

  it('turns Fixed off and moves the whole series, allowed by the library confirm', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-unfixed-moved' }))
    await screen.findByText(
      'Save the changes to only this "Locked event", or to this one and every upcoming one in its series?',
    )
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
        eventId: 'evt-locked',
        startAt: '2026-01-06T22:00:00.000Z',
        endAt: '2026-01-06T23:00:00.000Z',
        allDay: false,
        timeSeen: {
          startAt: '2026-01-06T20:00:00.000Z',
          endAt: '2026-01-06T21:00:00.000Z',
          allDay: false,
        },
        fields: { fixed: false },
        allowFixed: true,
      }),
    )
  })

  // #945: evt-1 fixed (chip lock, another tab) while its dialog showed it unfixed.
  describe('from a dialog opened before the occurrence was fixed', () => {
    function client(fixed: boolean): React.JSX.Element {
      return (
        <CalendarClient
          date={WEEK_START}
          events={SERIES_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, fixed } : e))}
          wakeHour={9}
          sleepHour={17}
          dayWindows={DAY_WINDOWS}
          use24h={false}
          defaultVisibility="busy"
          shareDetailsByDefault
        />
      )
    }

    async function saveStaleMove(scope: string): Promise<void> {
      const user = userEvent.setup()
      const { rerender } = render(client(false))
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      rerender(client(true))
      await user.click(
        await screen.findByRole('button', { name: 'event-form-save-retimed-unfixed' }),
      )
      await screen.findByText(EDIT_QUESTION)
      await user.click(screen.getByRole('button', { name: scope }))
    }

    it('"All in series" sends the move with no fixed', async () => {
      await saveStaleMove('All in series')

      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          startAt: '2026-01-06T09:30:00.000Z',
          endAt: '2026-01-06T10:30:00.000Z',
          allDay: false,
          timeSeen: TEST_EVENT_TIME,
        }),
      )
    })

    it('"This event" sends the move with no fixed', async () => {
      await saveStaleMove('This event')

      await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
      const payload = updateEventMock.mock.calls[0]![0] as Record<string, unknown>
      expect(payload).toMatchObject({ id: 'evt-1', startAt: '2026-01-06T09:30:00.000Z' })
      expect(payload).not.toHaveProperty('fixed')
    })
  })

  it('saves an unchanged edit as before, asking nothing', async () => {
    const user = userEvent.setup()
    renderSeries()

    // Seeded from the props-mapped library event, so the seed equals the row.
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed-mapped' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-untouched' }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/every upcoming one in its series/)).not.toBeInTheDocument()
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
  })

  it('Cancel after an edit Save saves nothing and opens the edit again as typed', async () => {
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-then-close' }))
    await screen.findByText(EDIT_QUESTION)
    expect(token()).toBe('0')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(token()).toBe('1'))
    await settle()
    expect(updateEventMock).not.toHaveBeenCalled()
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
    expect(token()).toBe('1')
    expect((await findKeptDraft('edit')).dataset.initialTitle).toBe('Edited title')

    // Saved again, it asks again, and this time the answer is stored.
    await user.click(screen.getByRole('button', { name: 'event-form-save-min' }))
    await screen.findByText(EDIT_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledOnce())
  })

  it('toasts and still refreshes when an "All in series" edit fails', async () => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({ error: 'Unauthorized' })
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await screen.findByText(EDIT_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not save event — calendar restored'),
    )
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it.each([
    ['This event', updateEventMock],
    ['All in series', updateSeriesOccurrencesMock],
  ])('keeps the typed edit open when an older build saves it as "%s"', async (choice, mock) => {
    mock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await screen.findByText(EDIT_QUESTION)
    await user.click(screen.getByRole('button', { name: choice }))

    await expectStaleNotice()
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialTitle).toBe('Edited title')
    expect(dialog.dataset.initialStart).toBe(STUB_EDIT_VALUES.startAt)
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual(STUB_EDIT_VALUES.details)
  })

  it('shows only the update notice when an older build saves "All in series"', async () => {
    updateSeriesOccurrencesMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderSeries()

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))

    await expectStaleNotice()
  })

  // An edit that shares more asks what "All in series" does with the upcoming
  // sessions, and sends the answer with it.
  describe('the question about the upcoming sessions', () => {
    const LINE = 'With All in series, also '
    const N1 = { id: 'n1', kind: 'note' as const, text: 'Bring chalk', shared: false }
    const N2 = { id: 'n2', kind: 'note' as const, text: 'Water', shared: true }
    /** evt-1 with something to share more and something to share less in every part. */
    const STORED = {
      visibility: 'friends' as 'friends' | 'public',
      locationVisible: true,
      descriptionVisible: false,
      details: [N1, N2],
    }

    type Series = SeriesPatternLink['sharing']

    /** Without `series`, the page has no link for the event's series. */
    function renderStored(stored: Partial<typeof STORED> = {}, series?: Series): void {
      const link = {
        pattern: 'Every day',
        href: '/events?edit=series-1',
        hasVariants: false,
        timeZone: 'UTC',
        times: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          slot: 0,
          startMinutes: 540,
        })),
      }
      render(
        <CalendarClient
          date={WEEK_START}
          events={SERIES_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, ...STORED, ...stored } : e))}
          wakeHour={9}
          sleepHour={17}
          dayWindows={DAY_WINDOWS}
          use24h={false}
          defaultVisibility="busy"
          shareDetailsByDefault
          seriesInfo={
            series === undefined ? undefined : { 'series-1': { ...link, sharing: series } }
          }
        />,
      )
    }

    async function questionFor(
      change: Partial<MockEventFormValues>,
      stored?: Partial<typeof STORED>,
      series?: Series,
    ): Promise<HTMLElement> {
      changedValues = change
      const user = userEvent.setup()
      renderStored(stored, series)
      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(screen.getByRole('button', { name: 'event-form-save-changed' }))
      const question = await screen.findByRole('alertdialog')
      expect(question).toHaveTextContent(EDIT_QUESTION)
      return question
    }

    it.each<{ readonly name: string; readonly change: Partial<MockEventFormValues> }>([
      { name: 'a looser level', change: { visibility: 'public' } },
      { name: 'a share switched on', change: { descriptionVisible: true } },
      { name: 'a block now shared', change: { details: [{ ...N1, shared: true }, N2] } },
      {
        name: 'one part looser beside a stricter one',
        change: { visibility: 'private', descriptionVisible: true },
      },
    ])('is there for $name', async ({ change }) => {
      expect(await questionFor(change)).toHaveTextContent(LINE)
    })

    it('is there for a location switched on', async () => {
      const question = await questionFor({ locationVisible: true }, { locationVisible: false })

      expect(question).toHaveTextContent(LINE)
    })

    it.each<{
      readonly name: string
      readonly change: Partial<MockEventFormValues>
      readonly series?: Series
    }>([
      {
        name: 'sharing less',
        change: {
          visibility: 'busy',
          locationVisible: false,
          details: [N1, { ...N2, shared: false }],
        },
      },
      { name: 'a new title', change: { title: 'Long run' } },
      {
        name: 'a new shared block and a removed one',
        change: { details: [N2, { ...N2, id: 'n3' }] },
      },
      {
        name: 'a block with new text and the same sharing',
        change: { details: [{ ...N1, text: 'Bring tape' }, N2] },
      },
      {
        name: 'a shared block with new text its series has unshared',
        change: { details: [N1, { ...N2, text: 'Milk' }] },
        series: {
          visibility: 'friends',
          locationVisible: true,
          descriptionVisible: false,
          details: [{ id: 'n2', shared: false }],
        },
      },
    ])('is not there for $name', async ({ change, series }) => {
      expect(await questionFor(change, {}, series)).not.toHaveTextContent(LINE)
    })

    // The sessions are measured against their series, not against the edited one.
    describe('measured against the series', () => {
      const SERIES: Series = {
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        details: [
          { id: 'n1', shared: false },
          { id: 'n2', shared: false },
        ],
      }
      const OPEN: Series = {
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
        details: [
          { id: 'n1', shared: true },
          { id: 'n2', shared: true },
        ],
      }

      it('is there for a session looser than its series, set to a level in between', async () => {
        const question = await questionFor(
          { visibility: 'friends' },
          { visibility: 'public' },
          SERIES,
        )

        expect(question).toHaveTextContent(LINE)
      })

      it.each<{ readonly name: string; readonly change: Partial<MockEventFormValues> }>([
        { name: 'level', change: { visibility: 'public' } },
        { name: 'description share', change: { descriptionVisible: true } },
        { name: 'shared blocks', change: { details: [{ ...N1, shared: true }, N2] } },
      ])('is not there for a stricter session set to its series’ own $name', async ({ change }) => {
        expect(await questionFor(change, {}, OPEN)).not.toHaveTextContent(LINE)
      })

      it('is not there for a block only the session’s weekday has', async () => {
        const question = await questionFor(
          { details: [{ ...N1, shared: true }, N2] },
          {},
          { ...SERIES, details: [{ id: 'other', shared: false }] },
        )

        expect(question).toHaveTextContent(EDIT_QUESTION)
        expect(question).not.toHaveTextContent(LINE)
      })

      it('is there for an upcoming stricter session set to its series’ own level', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T08:00:00.000Z') })
        try {
          const question = await questionFor({ visibility: 'public' }, {}, OPEN)

          expect(question).toHaveTextContent(LINE)
          expect(
            within(question).getByRole('radio', { name: 'Keep them as they are, this event too' }),
          ).toBeChecked()
        } finally {
          vi.useRealTimers()
        }
      })
    })

    it('counts the sessions with what the edit sends', async () => {
      const question = await questionFor({ visibility: 'public' })

      await waitFor(() =>
        expect(question).toHaveTextContent(
          'With All in series, also show 2 upcoming sessions to anyone who can open your profile?',
        ),
      )
      expect(fetchOpenedCountMock).toHaveBeenCalledExactlyOnceWith({
        seriesId: 'series-1',
        eventId: 'evt-1',
        visibility: 'public',
      })
    })

    it('"All in series" sends no answer for sessions kept as they are', async () => {
      const question = await questionFor({ visibility: 'public' })
      await userEvent.click(within(question).getByRole('button', { name: 'All in series' }))

      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          fields: { color: 'blue', visibility: 'public' },
        }),
      )
    })

    it('"All in series" sends the answer to share them too', async () => {
      const question = await questionFor({ visibility: 'public' })
      await userEvent.click(within(question).getByRole('radio', { name: 'Share them too' }))
      await userEvent.click(within(question).getByRole('button', { name: 'All in series' }))

      await waitFor(() =>
        expect(updateSeriesOccurrencesMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          fields: { color: 'blue', visibility: 'public' },
          upcomingSharing: 'share',
        }),
      )
    })

    it('is not there for a move', async () => {
      const user = userEvent.setup()
      renderStored()
      await user.click(screen.getByRole('button', { name: 'trigger-move' }))

      const question = await screen.findByRole('alertdialog')
      expect(question).toHaveTextContent(MOVE_QUESTION)
      expect(question).not.toHaveTextContent(LINE)
    })
  })
})

// "Keep private": the dialog's press sends the level the session already has.
describe('CalendarClient — Keep private', () => {
  beforeEach(resetMocks)

  const MOVED = EVENTS.map((e) =>
    e.id === 'evt-1' ? { ...e, visibility: 'private' as const, offerKeepPrivate: true } : e,
  )
  const IN_SERIES = MOVED.map((e) => (e.id === 'evt-1' ? { ...e, seriesId: 'series-1' } : e))
  const OPENED = {
    visibility: 'private',
    locationVisible: true,
    descriptionVisible: false,
  } as const

  // A Tuesday and Thursday series with per-day variants, so "Every Tuesday" is offered.
  const WEEKDAYS: Readonly<Record<string, SeriesPatternLink>> = {
    'series-1': {
      pattern: 'Tue, Thu: 1 variant',
      href: '/events?edit=series-1',
      hasVariants: true,
      timeZone: 'UTC',
      times: [
        { weekday: 2, slot: 0, startMinutes: 540 },
        { weekday: 4, slot: 0, startMinutes: 540 },
      ],
      sharing: { ...OPENED, locationVisible: false, details: [] },
    },
  }
  // The row holds the sharing the save sends back, so only the title is a change.
  const TIMED_IN_SERIES = IN_SERIES.map((e) =>
    e.id === 'evt-1' ? { ...e, ...OPENED, allDay: false } : e,
  )
  const KEPT_ONLY = "Kept this session private, but your other changes weren't saved"

  async function save(
    events: React.ComponentProps<typeof CalendarClient>['events'],
    change: Partial<MockEventFormValues>,
    seriesInfo?: Readonly<Record<string, SeriesPatternLink>>,
  ): Promise<ReturnType<typeof userEvent.setup>> {
    changedValues = { ...OPENED, color: null, ...change }
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
        seriesInfo={seriesInfo}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    expect(await screen.findByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-offer-keep-private',
      'true',
    )
    await user.click(screen.getByRole('button', { name: 'event-form-save-changed' }))
    return user
  }

  it('sends private on a save that pressed it', async () => {
    await save(MOVED, { keepPrivate: true })

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({ visibility: 'private' })
  })

  it('sends no level on a save that did not', async () => {
    await save(MOVED, { title: 'Long swim' })

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.lastCall![0]).not.toHaveProperty('visibility')
  })

  it('on a series session, saves it alone with no question when nothing else changed', async () => {
    await save(IN_SERIES, { keepPrivate: true })

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(updateEventMock.mock.lastCall![0]).toMatchObject({ visibility: 'private' })
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
  })

  it('records it for the session before "All in series" writes the other changes', async () => {
    const user = await save(IN_SERIES, { keepPrivate: true, title: 'Long swim' })

    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls).toEqual([[{ id: 'evt-1', visibility: 'private' }]])
    expect(updateEventMock.mock.invocationCallOrder[0]!).toBeLessThan(
      updateSeriesOccurrencesMock.mock.invocationCallOrder[0]!,
    )
    expect(updateSeriesOccurrencesMock.mock.lastCall![0]).not.toHaveProperty('fields.visibility')
  })

  it('writes nothing to the series when recording it is refused', async () => {
    updateEventMock.mockResolvedValue({ error: 'nope' })
    const user = await save(IN_SERIES, { keepPrivate: true, title: 'Long swim' })

    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
      'Could not save event — calendar restored',
    )
  })

  it.each<[string, unknown, string]>([
    ['for no named reason', { fieldErrors: {} }, KEPT_ONLY],
    ['for a named reason', SERIES_EDIT_FAILED, `${KEPT_ONLY}. ${SERIES_EDIT_FAILED}`],
  ])('says it was kept when "All in series" is then refused %s', async (_how, error, message) => {
    updateSeriesOccurrencesMock.mockResolvedValueOnce({ error })
    const user = await save(IN_SERIES, { keepPrivate: true, title: 'Long swim' })

    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(message))
  })

  async function everyTuesday(): Promise<ReturnType<typeof userEvent.setup>> {
    // The row's own times, so only the title is a change and no time goes with it.
    const stored = {
      allDay: false,
      startAt: '2026-01-06T09:00:00.000Z',
      endAt: '2026-01-06T10:00:00.000Z',
    }
    const change = { ...stored, keepPrivate: true, title: 'Long swim' }
    const user = await save(TIMED_IN_SERIES, change, WEEKDAYS)
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))
    return user
  }

  it('records it for the session before "Every Tuesday" writes the other changes', async () => {
    await everyTuesday()

    await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls).toEqual([[{ id: 'evt-1', visibility: 'private' }]])
    expect(updateEventMock.mock.invocationCallOrder[0]!).toBeLessThan(
      updateSeriesDayMock.mock.invocationCallOrder[0]!,
    )
  })

  it('says it was kept when "Every Tuesday" is then refused', async () => {
    updateSeriesDayMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    await everyTuesday()

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(KEPT_ONLY))
  })

  const EDITED = {
    error: EDITED_PLANS_ERROR,
    editedPlans: [{ id: 'evt-9', startAt: '2026-01-13T09:00:00.000Z', title: 'Long run' }],
  }

  it('writes nothing to the weekday when recording it is refused', async () => {
    updateEventMock.mockResolvedValue({ error: 'nope' })
    await everyTuesday()

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'Could not save event — calendar restored',
      ),
    )
    expect(updateSeriesDayMock).not.toHaveBeenCalled()
  })

  it('still says it was kept when recording again on "Save anyway" is refused', async () => {
    updateSeriesDayMock.mockResolvedValueOnce(EDITED)
    updateEventMock.mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce({ error: 'nope' })
    const user = await everyTuesday()

    await screen.findByText('Edited plans would be lost')
    await user.click(screen.getByRole('button', { name: 'Save anyway' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(KEPT_ONLY))
    expect(updateEventMock).toHaveBeenCalledTimes(2)
    expect(updateSeriesDayMock).toHaveBeenCalledTimes(1)
  })

  it('says it was kept when the edited-plans question is answered no', async () => {
    updateSeriesDayMock.mockResolvedValueOnce(EDITED)
    const user = await everyTuesday()

    await screen.findByText('Edited plans would be lost')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(KEPT_ONLY))
    expect(updateSeriesDayMock).toHaveBeenCalledTimes(1)
  })
})

// ── Every <Weekday> (cybond-specs#46) ────────────────────────────────────────

describe('CalendarClient — Every <Weekday> on a series with per-day variants', () => {
  beforeEach(resetMocks)

  // evt-1 (Tue 6 Jan, 09:00Z: a Tuesday in every zone from UTC-9 to UTC+14)
  // and evt-locked are occurrences of series-1; evt-done is a one-off.
  const SERIES_EVENTS = EVENTS.map((e) =>
    e.id === 'evt-done' ? e : { ...e, seriesId: 'series-1' },
  )
  // evt-1 is all-day in EVENTS; a weekday's time needs a timed one.
  const TIMED_EVENTS = SERIES_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, allDay: false } : e))
  // A Tuesday and Thursday series kept in UTC.
  const TUE_THU: SeriesPatternLink = {
    pattern: 'Tue, Thu: 1 variant',
    href: '/events?edit=series-1',
    hasVariants: true,
    timeZone: 'UTC',
    times: [
      { weekday: 2, slot: 0, startMinutes: 540 },
      { weekday: 4, slot: 0, startMinutes: 540 },
    ],
    sharing: {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      details: [],
    },
  }
  const WITH_VARIANTS = { 'series-1': TUE_THU }
  const WITHOUT_VARIANTS = {
    'series-1': { ...TUE_THU, pattern: 'Tue, Thu', hasVariants: false },
  }

  const MOVE_DAY_QUESTION =
    'Move only this "Test event", this one and every upcoming one on a Tuesday at 9:00 AM, or this one and every upcoming one in its series?'
  const EDIT_DAY_QUESTION =
    'Save the changes to only this "Test event", to this one and every upcoming one on a Tuesday at 9:00 AM, or to this one and every upcoming one in its series?'
  const EDIT_QUESTION =
    'Save the changes to only this "Test event", or to this one and every upcoming one in its series?'

  function renderSeries(
    seriesInfo: Readonly<Record<string, SeriesPatternLink>>,
    events: React.ComponentProps<typeof CalendarClient>['events'] = SERIES_EVENTS,
    use24h = false,
  ): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={use24h}
        defaultVisibility="busy"
        seriesInfo={seriesInfo}
      />,
    )
  }

  function token(): string | undefined {
    return screen.getByTestId('week-calendar-view').dataset.resyncToken
  }

  function choices(): string[] {
    const dialog = screen.getByRole('alertdialog')
    return within(dialog)
      .getAllByRole('button')
      .map((b) => b.textContent ?? '')
  }

  it('offers "Every Tuesday" on a move, and it moves that weekday in one call', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    expect(await screen.findByText(MOVE_DAY_QUESTION)).toBeInTheDocument()
    expect(choices()).toEqual(['Cancel', 'This event', 'Every Tuesday, 9:00 AM', 'All in series'])
    await user.click(screen.getByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(updateSeriesDayMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        startAt: '2026-01-06T09:00:00.000Z',
        endAt: '2026-01-06T10:00:00.000Z',
        timeSeen: {
          startAt: '2026-01-06T09:00:00.000Z',
          endAt: '2026-01-06T10:00:00.000Z',
          allDay: false,
        },
      }),
    )
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    expect(moveEventsMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  // Core refuses both with SERIES_DAY_CROSSING_ERROR or by keeping the row
  // timed, so the choice is never offered for them.
  it('leaves it out when the drop lands on another day', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move-next-day' }))
    await screen.findByText(
      'Move only this "Test event", or this one and every upcoming one in its series?',
    )
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  it('leaves it out when the moved occurrence is all-day', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(
      'Move only this "Test event", or this one and every upcoming one in its series?',
    )
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  it('leaves it out when the dialog moves a timed occurrence to another day', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-redated' }))
    await screen.findByText(EDIT_QUESTION)
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  it('keeps the two choices when the series has no variants', async () => {
    const user = userEvent.setup()
    renderSeries(WITHOUT_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(
      'Move only this "Test event", or this one and every upcoming one in its series?',
    )
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  describe('on a series with several times a day', () => {
    // 9:00 and 18:00 on Tuesdays, 18:00 alone moved to 18:30; no other variant.
    const TWICE: SeriesPatternLink = {
      ...TUE_THU,
      hasVariants: false,
      times: [
        { weekday: 2, slot: 0, startMinutes: 540 },
        { weekday: 2, slot: 3, startMinutes: 1110 },
        { weekday: 4, slot: 0, startMinutes: 540 },
      ],
    }

    function atSlot(seriesSlot: number): typeof TIMED_EVENTS {
      return TIMED_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, seriesSlot } : e))
    }

    it("offers the weekday with no variant too, at the edited event's own time", async () => {
      const user = userEvent.setup()
      renderSeries({ 'series-1': TWICE }, atSlot(3))
      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await screen.findByRole('alertdialog')
      expect(choices()).toEqual(['Cancel', 'This event', 'Every Tuesday, 6:30 PM', 'All in series'])
    })

    it('leaves the weekday out for an event of a time the series no longer has', async () => {
      const user = userEvent.setup()
      renderSeries({ 'series-1': TWICE }, atSlot(2))
      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await screen.findByRole('alertdialog')
      expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
    })

    it('names the time on the 24-hour clock when asked', async () => {
      const user = userEvent.setup()
      renderSeries({ 'series-1': TWICE }, atSlot(0), true)
      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await screen.findByRole('alertdialog')
      expect(choices()).toContain('Every Tuesday, 09:00')
    })
  })

  it('"This event" and "All in series" still save as before', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_DAY_QUESTION)
    await user.click(screen.getByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesOccurrencesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesDayMock).not.toHaveBeenCalled()
  })

  it('sends allowFixed for an occurrence the library confirmed as fixed', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move-fixed' }))
    await user.click(await screen.findByRole('button', { name: /^Every / }))

    await waitFor(() =>
      expect(updateSeriesDayMock).toHaveBeenCalledWith({
        eventId: 'evt-locked',
        startAt: '2026-01-06T20:00:00.000Z',
        endAt: '2026-01-06T21:00:00.000Z',
        allowFixed: true,
        timeSeen: {
          startAt: '2026-01-06T20:00:00.000Z',
          endAt: '2026-01-06T21:00:00.000Z',
          allDay: false,
        },
      }),
    )
  })

  it('offers it on a rename, and sends only the new title', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
    expect(await screen.findByText(EDIT_DAY_QUESTION)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(updateSeriesDayMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        title: 'Long run',
        timeSeen: {
          startAt: '2026-01-06T09:00:00.000Z',
          endAt: '2026-01-06T10:00:00.000Z',
          allDay: true,
        },
      }),
    )
    expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    expect(updateEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('offers it on a timed occurrence retimed in the dialog, and sends the new time', async () => {
    const user = userEvent.setup()
    renderSeries(
      WITH_VARIANTS,
      SERIES_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, allDay: false } : e)),
    )

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-retimed' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(updateSeriesDayMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        startAt: '2026-01-06T09:30:00.000Z',
        endAt: '2026-01-06T10:30:00.000Z',
        timeSeen: { ...TEST_EVENT_TIME, allDay: false },
      }),
    )
    expect(updateSeriesDayMock.mock.calls[0]![0]).not.toHaveProperty('allDay')
  })

  // #945: evt-1 fixed (chip lock, another tab) while its dialog showed it unfixed.
  it('sends a stale dialog\'s retime to "Every Tuesday" with no fixed', async () => {
    const user = userEvent.setup()
    const timed = (fixed: boolean): React.ComponentProps<typeof CalendarClient>['events'] =>
      TIMED_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, fixed } : e))
    const client = (fixed: boolean): React.JSX.Element => (
      <CalendarClient
        date={WEEK_START}
        events={timed(fixed)}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        seriesInfo={WITH_VARIANTS}
      />
    )
    const { rerender } = render(client(false))

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    rerender(client(true))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-retimed-unfixed' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(updateSeriesDayMock).toHaveBeenCalledWith({
        eventId: 'evt-1',
        startAt: '2026-01-06T09:30:00.000Z',
        endAt: '2026-01-06T10:30:00.000Z',
        timeSeen: { ...TEST_EVENT_TIME, allDay: false },
      }),
    )
  })

  it('leaves it out when an all-day occurrence is retimed', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-retimed' }))
    await screen.findByText(EDIT_QUESTION)
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  // A weekday holds only a title, description and time: an edit changing more
  // (here colour, location, details, reminder, all-day) is never cut down to fit.
  it('keeps the two choices for an edit a weekday cannot hold', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await screen.findByText(EDIT_QUESTION)
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  it('Cancel saves nothing and re-seeds the grid at once', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await screen.findByText(MOVE_DAY_QUESTION)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(token()).toBe('1'))
    expect(updateSeriesDayMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it.each([
    SERIES_DAY_FREQ_ERROR,
    SERIES_DAY_CROSSING_ERROR,
    NOT_ON_SERIES_DAY,
    SERIES_VARIANT_DAYS_ERROR,
    SERIES_VARIANT_SLOT_ERROR,
    SERIES_FIXED,
    FIXED_EVENT_ERROR,
    SERIES_EDIT_FAILED,
    fixedSessionInTheWay('Tue, Jan 6, 9:00 AM'),
  ])('toasts the weekday refusal "%s" as it is', async (refusal) => {
    updateSeriesDayMock.mockResolvedValueOnce({ error: refusal })
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(refusal))
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(token()).toBe('1'))
  })

  it('shows only the update notice when an older build saves "Every Tuesday"', async () => {
    updateSeriesDayMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)

    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await expectStaleNotice()
  })

  it('keeps the typed rename open when an older build saves it for "Every Tuesday"', async () => {
    updateSeriesDayMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await expectStaleNotice()
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialTitle).toBe('Long run')
    // What the rename left alone still reads as the dialog first showed it.
    expect(dialog.dataset.initialStart).toBe('2026-01-06T09:00:00.000Z')
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual([
      { id: 'n1', kind: 'note', text: 'Bring chalk', shared: false },
    ])
  })

  const EDITED_REFUSAL = {
    error: EDITED_PLANS_ERROR,
    editedPlans: [
      {
        id: 'evt-9',
        title: 'Core',
        date: '2026-01-13',
        startAt: new Date(2026, 0, 13, 18, 30).toISOString(),
      },
    ],
  }

  async function renameEveryTuesday(): Promise<ReturnType<typeof userEvent.setup>> {
    updateSeriesDayMock.mockResolvedValueOnce(EDITED_REFUSAL)
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))
    expect(await screen.findByText('Core, Tue, Jan 13, 6:30 PM')).toBeInTheDocument()
    return user
  }

  it('names the sessions on the 24-hour clock when asked', async () => {
    updateSeriesDayMock.mockResolvedValueOnce(EDITED_REFUSAL)
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS, true)
    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 09:00' }))

    expect(await screen.findByText('Core, Tue, Jan 13, 18:30')).toBeInTheDocument()
  })

  it('saves "Every Tuesday" again with the sessions the person agreed to lose', async () => {
    const user = await renameEveryTuesday()

    await user.click(screen.getByRole('button', { name: 'Save anyway' }))

    await waitFor(() => expect(updateSeriesDayMock).toHaveBeenCalledTimes(2))
    expect(updateSeriesDayMock).toHaveBeenLastCalledWith({
      eventId: 'evt-1',
      title: 'Long run',
      replaceEditedPlans: ['evt-9'],
      timeSeen: {
        startAt: '2026-01-06T09:00:00.000Z',
        endAt: '2026-01-06T10:00:00.000Z',
        allDay: true,
      },
    })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('reopens the typed form, sending nothing more, when the person cancels', async () => {
    const user = await renameEveryTuesday()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect((await findKeptDraft('edit')).dataset.initialTitle).toBe('Long run')
    expect(updateSeriesDayMock).toHaveBeenCalledTimes(1)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it.each(['Cancel', 'Save anyway'])(
    'hands focus back to what was dragged from once the question closes on %s',
    async (answer) => {
      updateSeriesDayMock.mockResolvedValueOnce(EDITED_REFUSAL)
      const user = userEvent.setup()
      renderSeries(WITH_VARIANTS, TIMED_EVENTS)
      const dragged = screen.getByRole('button', { name: 'trigger-move' })
      await user.click(dragged)
      await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

      await screen.findByText('Edited plans would be lost')
      await user.click(screen.getByRole('button', { name: answer }))

      await waitFor(() => expect(dragged).toHaveFocus())
    },
  )

  it('leaves a dragged session where it was when the person cancels', async () => {
    updateSeriesDayMock.mockResolvedValueOnce(EDITED_REFUSAL)
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, TIMED_EVENTS)
    await user.click(screen.getByRole('button', { name: 'trigger-move' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await user.click(await screen.findByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(updateSeriesDayMock).toHaveBeenCalledTimes(1)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('toasts the generic failure for any other weekday refusal', async () => {
    updateSeriesDayMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
    await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not save event — calendar restored'),
    )
    await waitFor(() => expect(token()).toBe('1'))
  })

  /** evt-1, timed, at `start` and an hour long. */
  function timedAt(start: string, end: string): typeof TIMED_EVENTS {
    return TIMED_EVENTS.map((e) => (e.id === 'evt-1' ? { ...e, start, end } : e))
  }

  function editDayQuestion(day: string): string {
    return `Save the changes to only this "Test event", to this one and every upcoming one on a ${day}, or to this one and every upcoming one in its series?`
  }

  // Core reads the weekday and the local date on the series' wall clock (UTC
  // when it has none), so the client asks in that zone, not the browser's.
  describe("read on the series' wall clock, not the browser's", () => {
    const ORIGINAL_TZ = process.env['TZ']
    beforeEach(() => {
      process.env['TZ'] = 'America/Los_Angeles'
    })
    afterEach(() => {
      if (ORIGINAL_TZ === undefined) delete process.env['TZ']
      else process.env['TZ'] = ORIGINAL_TZ
    })

    const IN_TOKYO = {
      'series-1': {
        ...TUE_THU,
        timeZone: 'Asia/Tokyo',
        times: [
          { weekday: 2, slot: 0, startMinutes: 540 },
          { weekday: 3, slot: 0, startMinutes: 300 },
        ],
      },
    }
    // Tue 6 Jan 20:00Z: Tuesday noon in Los Angeles, Wednesday 05:00 in Tokyo.
    const LATE_TUESDAY = timedAt('2026-01-06T20:00:00.000Z', '2026-01-06T21:00:00.000Z')

    it('names the weekday the series keeps', async () => {
      const user = userEvent.setup()
      renderSeries(IN_TOKYO, LATE_TUESDAY)

      await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
      await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
      expect(await screen.findByText(editDayQuestion('Wednesday at 5:00 AM'))).toBeInTheDocument()
      expect(choices()).toEqual([
        'Cancel',
        'This event',
        'Every Wednesday, 5:00 AM',
        'All in series',
      ])
    })

    // The drop at Tue 09:00Z stays on Tuesday in Los Angeles but leaves
    // Wednesday for Tuesday in Tokyo: core's SERIES_DAY_CROSSING_ERROR.
    it("leaves it out for a drop on the browser's day but another day of the series", async () => {
      const user = userEvent.setup()
      renderSeries(IN_TOKYO, LATE_TUESDAY)

      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await screen.findByText(
        'Move only this "Test event", or this one and every upcoming one in its series?',
      )
      expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
    })

    // Tue 07:00Z is Monday 23:00 in Los Angeles: the drop at 09:00Z crosses
    // the browser's midnight but stays on Tuesday in UTC, the series' zone.
    it("offers it for a drop on another browser day but the series' same day", async () => {
      const user = userEvent.setup()
      renderSeries(WITH_VARIANTS, timedAt('2026-01-06T07:00:00.000Z', '2026-01-06T08:00:00.000Z'))

      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await user.click(await screen.findByRole('button', { name: 'Every Tuesday, 9:00 AM' }))
      await waitFor(() =>
        expect(updateSeriesDayMock).toHaveBeenCalledWith({
          eventId: 'evt-1',
          startAt: '2026-01-06T09:00:00.000Z',
          endAt: '2026-01-06T10:00:00.000Z',
          timeSeen: {
            startAt: '2026-01-06T07:00:00.000Z',
            endAt: '2026-01-06T08:00:00.000Z',
            allDay: false,
          },
        }),
      )
    })
  })

  // Core refuses NOT_ON_SERIES_DAY for a row moved on its own to a day its
  // weekly rule skips, so the choice is not offered there.
  it('leaves it out on an occurrence moved on its own to a day the rule skips', async () => {
    const user = userEvent.setup()
    renderSeries(WITH_VARIANTS, timedAt('2026-01-07T09:00:00.000Z', '2026-01-07T10:00:00.000Z'))

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-renamed' }))
    await screen.findByText(EDIT_QUESTION)
    expect(choices()).toEqual(['Cancel', 'This event', 'All in series'])
  })

  it.each([SERIES_VARIANT_DAYS_ERROR, SERIES_VARIANT_SLOT_ERROR])(
    'toasts the "All in series" variant refusal "%s" as it is',
    async (refusal) => {
      updateSeriesOccurrencesMock.mockResolvedValueOnce({ error: refusal })
      const user = userEvent.setup()
      renderSeries(WITH_VARIANTS)

      await user.click(screen.getByRole('button', { name: 'trigger-move' }))
      await user.click(await screen.findByRole('button', { name: 'All in series' }))

      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(refusal))
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
    },
  )
})

// ── My templates (cybond-specs#31 slice 1) ────────────────────────────────────

describe('CalendarClient — My templates', () => {
  beforeEach(resetMocks)

  const TEMPLATES = [
    {
      id: 'tpl-1',
      name: 'Leg day',
      title: 'Legs',
      durationMinutes: 45,
      allDay: false,
      color: 'blue',
      details: [],
    },
  ]

  function renderWithTemplates(
    saveEventAsTemplate?: (input: unknown) => Promise<unknown>,
    events: typeof EVENTS = EVENTS,
  ): void {
    render(
      <CalendarClient
        date={WEEK_START}
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        myTemplates={TEMPLATES}
        saveEventAsTemplate={
          saveEventAsTemplate as React.ComponentProps<typeof CalendarClient>['saveEventAsTemplate']
        }
      />,
    )
  }

  it('lists my templates in the edit dialog and binds Save as template to the edited event', async () => {
    const save = vi.fn().mockResolvedValue({ data: { id: 'tpl-2' } })
    const user = userEvent.setup()
    renderWithTemplates(save)

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.myTemplates).toBe('["Leg day"]')
    expect(dialog.dataset.hasSaveAsTemplate).toBe('true')

    await user.click(within(dialog).getByRole('button', { name: 'event-form-save-as-template' }))
    expect(save).toHaveBeenCalledWith({ eventId: 'evt-1', name: 'Kept name' })
  })

  it('lists my templates in the new-event dialog, with no Save as template', async () => {
    const user = userEvent.setup()
    renderWithTemplates(vi.fn())

    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.myTemplates).toBe('["Leg day"]')
    expect(dialog.dataset.hasSaveAsTemplate).toBe('false')
  })

  it('offers no Save as template for an edit target that is not a stored event of mine', async () => {
    const user = userEvent.setup()
    renderWithTemplates(
      vi.fn(),
      EVENTS.filter((e) => e.id !== 'evt-1'),
    )

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.hasSaveAsTemplate).toBe('false')
  })

  it('offers no Save as template when no save action is handed down', async () => {
    const user = userEvent.setup()
    renderWithTemplates()

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.hasSaveAsTemplate).toBe('false')
  })
})

// ── a tab on an older build (cybond-specs#49) ────────────────────────────────

// The browser's Back asks before it closes a sheet opened over typed text (#799).
describe('CalendarClient — a sheet that opens on something unsaved says so', () => {
  beforeEach(resetMocks)

  const openedUnsaved = async (): Promise<string | undefined> =>
    (await screen.findByRole('dialog', { name: 'event-form' })).dataset.openedUnsaved

  it.each(['title', 'start', 'end', 'color', 'location', 'description'])(
    'a changed %s from the popover',
    async (what) => {
      const user = userEvent.setup()
      renderClient()
      await user.click(screen.getByRole('button', { name: `trigger-popover-edit-${what}` }))
      expect(await openedUnsaved()).toBe('true')
    },
  )

  it('not an event the popover left as stored, also right after a changed one', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-popover-edit-title' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-close' }))
    await user.click(screen.getByRole('button', { name: 'trigger-popover-edit-nothing' }))
    expect(await openedUnsaved()).toBe('false')
  })

  it('an edit kept from an older build', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-popover-edit-nothing' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    expect(await openedUnsaved()).toBe('true')
  })

  it('a new event kept from an older build, not the next new one', async () => {
    createEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    const openNew = async (): Promise<void> => {
      await user.click(screen.getByRole('button', { name: 'Add' }))
      await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    }
    await openNew()
    expect(await openedUnsaved()).toBe('false')
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    expect(await openedUnsaved()).toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    await openNew()
    expect(await openedUnsaved()).toBe('false')
  })
})

describe('CalendarClient — a save from an older build', () => {
  beforeEach(resetMocks)

  it.each([
    ['a drag-create', createEventMock, ['trigger-create']],
    ['a Shift drag as one day series', createDaySeriesMock, ['trigger-create-span']],
    ['a span of differing days', createEventsMock, ['trigger-create-span-mismatched']],
    ['a move', moveEventsMock, ['trigger-move']],
    ['a complete toggle', updateEventMock, ['trigger-toggle-complete']],
    ['a lock toggle', updateEventMock, ['trigger-toggle-lock']],
    ['a fixed delete', deleteEventMock, ['trigger-delete-fixed']],
  ])('shows only the update notice for %s', async (_, mock, clicks) => {
    mock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    for (const name of clicks) await user.click(screen.getByRole('button', { name }))
    await expectStaleNotice()
  })

  it('shows only the update notice for a confirmed delete', async () => {
    deleteEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    await expectStaleNotice()
  })

  it('shows only the update notice for an edit, and keeps the typed edit open', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialTitle).toBe('Edited title')
    expect(dialog.dataset.initialStart).toBe(STUB_EDIT_VALUES.startAt)
    expect(dialog.dataset.initialLocation).toBe('Office')
    expect(dialog.dataset.initialDescription).toBe('notes')
    expect(dialog.dataset.initialColor).toBe('violet')
    expect(dialog.dataset.initialRemind).toBe('30')
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual(STUB_EDIT_VALUES.details)
  })

  // The typed edit only seeds the fields: the dialog compares against the
  // stored event, so a resubmitted draft still sends its details and Fixed.
  it('opens the kept edit over the stored event as its baseline', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const first = await screen.findByRole('dialog', { name: 'event-form' })
    const stored = JSON.parse(first.dataset.baseline!) as Partial<MockEventFormValues>
    expect(stored).toMatchObject({ title: 'Test event', details: EVENTS[0]!.details })
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()

    const dialog = await findKeptDraft('edit')
    expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual(STUB_EDIT_VALUES.details)
    expect(JSON.parse(dialog.dataset.baseline!)).toEqual(stored)
  })

  it('keeps the stored Fixed as the baseline of a kept draft that turned it off', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit-fixed' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save-unfixed-moved' }))
    await expectStaleNotice()

    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialFixed).toBe('false')
    expect(dialog.dataset.initialStart).toBe(STUB_UNFIXED_MOVED_VALUES.startAt)
    // evt-locked as stored, not the time the popover handed over.
    expect(JSON.parse(dialog.dataset.baseline!)).toMatchObject({
      fixed: true,
      startAt: '2026-01-06T20:00:00.000Z',
      endAt: '2026-01-06T21:00:00.000Z',
    })
  })

  it('re-seeds once the kept edit is closed, and a later edit opens from the stored event', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    await findKeptDraft('edit')

    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe('2')

    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'event-form' })
    expect(dialog.dataset.initialTitle).toBe('Test event')
    expect(dialog.dataset.initialDescription).toBe('leg day')
  })

  it('hands focus back to the all-day chip when its edit dialog closes', async () => {
    const user = userEvent.setup()
    renderClient()
    const chip = screen.getByRole('button', { name: 'trigger-all-day-chip' })
    await user.click(chip)
    await findKeptDraft('edit')

    const close = screen.getByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(chip).toHaveFocus()
  })

  // A timed chip's press opens the library's own popover, so the client opens nothing.
  it('opens no edit dialog for a timed chip', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-timed-chip' }))
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })

  it('asks before a fixed all-day chip opens its edit, and opens it on Edit anyway', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-all-day-chip-fixed' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await user.click(within(confirm).getByRole('button', { name: 'Edit anyway' }))
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialFixed).toBe('true')
  })

  it('leaves a fixed all-day chip closed on Cancel, with focus back on the chip', async () => {
    const user = userEvent.setup()
    renderClient()
    const chip = screen.getByRole('button', { name: 'trigger-all-day-chip-fixed' })
    await user.click(chip)
    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    await waitFor(() => expect(chip).toHaveFocus())
  })

  it('hands focus back to the all-day chip when its kept edit closes', async () => {
    updateEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    const chip = screen.getByRole('button', { name: 'trigger-all-day-chip' })
    await user.click(chip)
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    await findKeptDraft('edit')

    const close = screen.getByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(chip).toHaveFocus()
  })

  it.each([
    ['an event', createEventMock, 'event-form-save', STUB_EDIT_VALUES],
    ['repeated events', createEventsMock, 'event-form-save-repeat-on', STUB_REPEAT_ON_VALUES],
    ['a series', createSeriesMock, 'event-form-save-recurring', STUB_RECURRING_VALUES],
  ])(
    'shows only the update notice when the Add menu creates %s, and keeps what was typed',
    async (_, mock, save, typed) => {
      mock.mockRejectedValueOnce(staleBuild())
      const user = userEvent.setup()
      renderClient()
      await user.click(screen.getByRole('button', { name: 'Add' }))
      await user.click(screen.getByRole('menuitem', { name: 'Event' }))
      await user.click(screen.getByRole('button', { name: save }))
      await expectStaleNotice()
      const dialog = await findKeptDraft('create')
      expect(dialog.dataset.initialTitle).toBe(typed.title)
      expect(dialog.dataset.initialStart).toBe(typed.startAt)
      expect(dialog.dataset.initialDescription).toBe(typed.description ?? '')
      expect(dialog.dataset.initialFreq).toBe(typed.recurrence?.freq ?? '')
      expect(dialog.dataset.initialWeekdays).toBe((typed.recurrence?.weekdays ?? []).join(','))
      expect(dialog.dataset.initialRepeatOn).toBe((typed.repeatOn ?? []).join(','))
      expect(JSON.parse(dialog.dataset.initialDetails!)).toEqual(typed.details ?? null)
    },
  )

  it('hands focus back to Add when the kept Add draft closes', async () => {
    createEventMock.mockRejectedValueOnce(staleBuild())
    const user = userEvent.setup()
    renderClient()
    const add = screen.getByRole('button', { name: 'Add' })
    await user.click(add)
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await expectStaleNotice()
    await findKeptDraft('create')

    const close = screen.getByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    expect(add).toHaveFocus()
  })
})

describe('CalendarClient — a save with no answer', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    resetMocks()
    fetchMock.mockReset().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const noAnswer = (): Error => new TypeError('Failed to fetch')
  /** What a notice of more than one short line is shown with. */
  const LONG = { duration: 15_000, className: 'whitespace-pre-line' }

  function expectUnconfirmed(): Promise<void> {
    return waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(UNCONFIRMED_NOTICE, expect.anything()),
    )
  }

  async function openAddForm(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Event' }))
  }

  it('opens the new-event form again, and refreshes once the server answers', async () => {
    let answer!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => (answer = resolve))
    // The error report is a request of its own.
    fetchMock.mockImplementation((url) =>
      url === '/api/reminders/due' ? pending : Promise.resolve(new Response('{}')),
    )
    createEventMock.mockRejectedValueOnce(noAnswer())
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await expectUnconfirmed()
    const dialog = await findKeptDraft('create')
    expect(dialog.dataset.initialTitle).toBe(STUB_EDIT_VALUES.title)
    expect(refreshMock).not.toHaveBeenCalled()
    await act(async () => answer(new Response('{}')))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['no answer', noAnswer],
    ['an older build', staleBuild],
  ])('never says a create with %s was saved', async (_case, failure) => {
    createEventMock.mockRejectedValueOnce(failure())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await findKeptDraft('create')
    expect(document.querySelector('[data-saved-announcer]')).toHaveTextContent('')
  })

  it('opens the edit form again over what was typed', async () => {
    updateEventMock.mockRejectedValueOnce(noAnswer())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    await user.click(await screen.findByRole('button', { name: 'event-form-save' }))
    await expectUnconfirmed()
    const dialog = await findKeptDraft('edit')
    expect(dialog.dataset.initialTitle).toBe(STUB_EDIT_VALUES.title)
  })

  it('opens the full form over a drag-create, and sends the same event on the next try', async () => {
    createEventMock.mockRejectedValueOnce(noAnswer())
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await expectUnconfirmed()
    const dialog = await findKeptDraft('create')
    const [first] = createEventMock.mock.calls[0]! as [{ id: string; title: string }]
    expect(dialog.dataset.initialTitle).toBe(first.title)
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(2))
    expect(createEventMock.mock.calls[1]![0]).toMatchObject({ id: first.id })
    expect(first.id).toEqual(expect.any(String))
  })

  it('gives a form opened after a closed draft an event of its own', async () => {
    createEventMock.mockRejectedValueOnce(noAnswer())
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await findKeptDraft('create')
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    await openAddForm(user)
    await user.click(screen.getByRole('button', { name: 'event-form-save' }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(2))
    const [first, second] = createEventMock.mock.calls.map(([sent]) => (sent as { id: string }).id)
    expect(second).not.toBe(first)
  })

  it('keeps a draft back while another new-event form is open', async () => {
    let fail!: (error: Error) => void
    createEventMock.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'trigger-create' }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    await openAddForm(user)
    await act(async () => fail(noAnswer()))
    await expectUnconfirmed()
    const other = screen.getByRole('dialog', { name: 'event-form' })
    expect(other.dataset.openedUnsaved).not.toBe('true')
    await user.click(screen.getByRole('button', { name: 'event-form-close' }))
    await findKeptDraft('create')
  })

  /** A save left hanging, to fail later. */
  function hang(mock: typeof updateEventMock): () => Promise<void> {
    let fail!: (error: Error) => void
    mock.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
    return () => act(async () => fail(noAnswer()))
  }

  const dialogNow = (): HTMLElement => screen.getByRole('dialog', { name: 'event-form' })
  const press = (user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> =>
    user.click(screen.getByRole('button', { name }))

  it('opens every waiting draft, oldest first, as each form before it closes', async () => {
    const failEdit = hang(updateEventMock)
    const failCreate = hang(createEventMock)
    const failFixed = hang(updateEventMock)
    const user = userEvent.setup()
    renderClient()
    await press(user, 'trigger-edit')
    await press(user, 'event-form-save-renamed')
    await press(user, 'trigger-create')
    await waitFor(() => expect(createEventMock).toHaveBeenCalledOnce())
    await press(user, 'trigger-edit-fixed')
    await press(user, 'event-form-save')
    await openAddForm(user)
    const typing = dialogNow()
    await failEdit()
    await failCreate()
    await failFixed()
    expect(dialogNow()).toBe(typing)

    const opened: string[] = []
    for (let left = 3; left > 0; left -= 1) {
      await press(user, 'event-form-close')
      const { mode, openedUnsaved, initialTitle } = dialogNow().dataset
      expect(openedUnsaved).toBe('true')
      opened.push(`${mode}: ${initialTitle}`)
    }
    expect(opened).toEqual([
      expect.stringMatching(/^edit: /),
      expect.stringMatching(/^create: /),
      `edit: ${STUB_EDIT_VALUES.title}`,
    ])
    await press(user, 'event-form-close')
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
  })

  it('hands focus back to Add when a new-event draft that waited closes', async () => {
    const failFirst = hang(createEventMock)
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await press(user, 'event-form-save')
    await press(user, 'trigger-edit')
    await failFirst()
    await press(user, 'event-form-close')
    await findKeptDraft('create')
    const close = screen.getByRole('button', { name: 'event-form-close' })
    close.focus()
    await user.click(close)
    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })

  it('sends one series id, and says an earlier try may be saved when the next is refused', async () => {
    createSeriesMock
      .mockRejectedValueOnce(noAnswer())
      .mockResolvedValueOnce({ error: "Couldn't create this series. Try again." })
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await user.click(screen.getByRole('button', { name: 'event-form-save-recurring' }))
    await findKeptDraft('create')
    await user.click(screen.getByRole('button', { name: 'event-form-save-recurring' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenLastCalledWith(EARLIER_TRY_REFUSED, LONG))
    const [first, second] = createSeriesMock.mock.calls.map(([sent]) => (sent as { id: string }).id)
    expect(first).toEqual(expect.any(String))
    expect(second).toBe(first)
    await findKeptDraft('create')
  })

  it('says what is stored when it differs, keeps the draft, and sends nothing more', async () => {
    createEventMock.mockRejectedValueOnce(noAnswer()).mockImplementationOnce((sent: object) =>
      Promise.resolve({
        data: {
          ...sent,
          startAt: new Date(STUB_EDIT_VALUES.startAt!),
          endAt: new Date(STUB_EDIT_VALUES.endAt!),
          title: 'Dentist',
        },
      }),
    )
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await press(user, 'event-form-save')
    await findKeptDraft('create')
    const told = `${ALREADY_SAVED}\nStored title: Dentist.`
    // The second of these switches Repeat on: that is still the same form.
    for (const [times, button] of ['event-form-save', 'event-form-save-recurring'].entries()) {
      toastErrorMock.mockClear()
      refreshMock.mockClear()
      await press(user, button)
      await waitFor(() => expect(toastErrorMock).toHaveBeenLastCalledWith(told, LONG))
      const dialog = await findKeptDraft('create')
      if (times === 0) expect(dialog.dataset.initialTitle).toBe(STUB_EDIT_VALUES.title)
      // Closing the form shows the calendar as stored.
      await waitFor(() => expect(refreshMock).toHaveBeenCalled())
      expect(createEventMock).toHaveBeenCalledTimes(2)
    }
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it.each([
    ['event-form-save', createEventMock, () => Promise.reject(noAnswer())],
    // Another kind is sent only after a try that stored nothing.
    [
      'event-form-save-recurring',
      createSeriesMock,
      () => Promise.resolve({ error: 'Too many requests' }),
    ],
  ])(
    'names the source of a duplicate when its waiting draft is sent by %s',
    async (button, mock, firstAnswer) => {
      createEventMock.mockImplementationOnce(firstAnswer)
      const user = userEvent.setup()
      renderClient()
      await press(user, 'trigger-duplicate')
      await press(user, 'trigger-create')
      await findKeptDraft('create')
      await press(user, button)
      await waitFor(() =>
        expect(mock).toHaveBeenLastCalledWith(expect.objectContaining({ duplicateOf: 'evt-dup' })),
      )
    },
  )

  it.each([
    ['repeat-on', 'repeat-on', STUB_REPEAT_ON_VALUES],
    ['repeat-on', '', STUB_EDIT_VALUES],
    ['', 'repeat-on', STUB_REPEAT_ON_VALUES],
    ['', 'recurring', STUB_RECURRING_VALUES],
    ['recurring', '', STUB_EDIT_VALUES],
  ])(
    'after "%s" with no answer, "%s" sends nothing, says so each time and keeps the draft',
    async (firstSave, nextSave, typed) => {
      const pressSave = (kind: string): Promise<void> =>
        press(user, ['event-form-save', kind].filter(Boolean).join('-'))
      const mocks = [createEventMock, createEventsMock, createSeriesMock]
      for (const mock of mocks) mock.mockRejectedValue(noAnswer())
      const user = userEvent.setup()
      renderClient()
      await openAddForm(user)
      await pressSave(firstSave)
      await expectUnconfirmed()
      await findKeptDraft('create')
      for (let times = 0; times < 2; times += 1) {
        toastErrorMock.mockClear()
        await pressSave(nextSave)
        await waitFor(() => expect(toastErrorMock.mock.calls).toEqual([[NOT_SENT_AGAIN, LONG]]))
        const dialog = await findKeptDraft('create')
        expect(dialog.dataset.initialTitle).toBe(typed.title)
      }
      expect(mocks.flatMap((mock) => mock.mock.calls)).toHaveLength(1)
    },
  )

  it('sends the same event again once the days are unticked', async () => {
    createEventMock.mockRejectedValueOnce(noAnswer())
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    for (const button of ['event-form-save', 'event-form-save-repeat-on', 'event-form-save']) {
      await press(user, button)
      if (createEventMock.mock.calls.length === 1) await findKeptDraft('create')
    }
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(2))
    const [first, second] = createEventMock.mock.calls.map(([sent]) => (sent as { id: string }).id)
    expect(second).toBe(first)
    expect(createEventsMock).not.toHaveBeenCalled()
  })

  it.each([
    ['an event', createEventMock, 'event-form-save', STUB_EDIT_VALUES.title],
    ['several days', createEventsMock, 'event-form-save-repeat-on', STUB_REPEAT_ON_VALUES.title],
    ['a series', createSeriesMock, 'event-form-save-recurring', STUB_RECURRING_VALUES.title],
  ])('keeps the draft when the first save of %s is refused', async (_, mock, button, title) => {
    mock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await press(user, button)
    const dialog = await findKeptDraft('create')
    expect(dialog.dataset).toMatchObject({ initialTitle: title, openedUnsaved: 'true' })
    expect(toastErrorMock.mock.calls).toEqual([[expect.stringMatching(/^Could not create /)]])
    // Nothing was stored, so any kind can be sent next.
    await press(user, 'event-form-save-repeat-on')
    await waitFor(() => expect(createEventsMock).toHaveBeenCalled())
  })

  it('opens the full form over a drag-create that is refused', async () => {
    createEventMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    renderClient()
    await press(user, 'trigger-create')
    const dialog = await findKeptDraft('create')
    const [sent] = createEventMock.mock.calls[0]! as [{ title: string }]
    expect(dialog.dataset.initialTitle).toBe(sent.title)
  })

  it('waits for the server before a refresh while there is no connection', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    let answer!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    renderClient()
    await user.click(screen.getByRole('button', { name: 'toolbar-changed' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(refreshMock).not.toHaveBeenCalled()
    await act(async () => answer(new Response('{}')))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
  })

  it.each(['cancelled', 'refused'])(
    'only draws the stored events again when the delete was %s',
    async (how) => {
      deleteEventMock.mockResolvedValue({ error: 'refused' })
      const user = userEvent.setup()
      renderClient()
      await press(user, 'trigger-delete')
      await press(user, how === 'cancelled' ? 'Cancel' : 'Delete')
      if (how === 'refused') await waitFor(() => expect(refreshMock).toHaveBeenCalled())
      const token = (): number =>
        Number(screen.getByTestId('week-calendar-view').dataset.resyncToken)
      // The refresh after a refused delete, and a cancelled one, re-seed the grid once.
      await waitFor(() => expect(token()).toBe(1))
      await press(user, 'trigger-restore')
      expect(token()).toBe(2)
      expect(toastInfoMock).not.toHaveBeenCalled()
    },
  )

  it('keeps a draft back while a short form is open on the grid', async () => {
    const failCreate = hang(createEventMock)
    const user = userEvent.setup()
    renderClient()
    await press(user, 'trigger-create')
    await waitFor(() => expect(createEventMock).toHaveBeenCalledOnce())
    const popover = document.createElement('div')
    popover.setAttribute('data-radix-popper-content-wrapper', '')
    popover.innerHTML = '<form></form>'
    document.body.append(popover)
    await failCreate()
    await expectUnconfirmed()
    expect(screen.queryByRole('dialog', { name: 'event-form' })).not.toBeInTheDocument()
    popover.remove()
    await findKeptDraft('create')
  })

  it('keeps the draft, and says nothing of an earlier try, when an older build is then refused', async () => {
    createEventMock.mockRejectedValueOnce(staleBuild()).mockResolvedValueOnce({ error: 'refused' })
    const user = userEvent.setup()
    renderClient()
    await openAddForm(user)
    await press(user, 'event-form-save')
    await findKeptDraft('create')
    await press(user, 'event-form-save')
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenLastCalledWith('Could not create event — calendar restored'),
    )
    await findKeptDraft('create')
  })
})

describe('CalendarClient — focus and announcements after a question', () => {
  beforeEach(resetMocks)

  const button = (name: string): HTMLElement => screen.getByRole('button', { name })
  const answer = async (user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> => {
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  }

  it('returns to what had focus when the delete question is cancelled', async () => {
    const user = userEvent.setup()
    renderClient()
    await user.click(button('trigger-delete'))

    await answer(user, 'Cancel')

    await waitFor(() => expect(button('trigger-delete')).toHaveFocus())
  })

  it('returns to the event when the form its popover opened closes', async () => {
    const user = userEvent.setup()
    renderClient()
    const event = document.body.appendChild(document.createElement('button'))
    event.focus()
    // The popover takes focus, and has left the page once its form is open.
    const popover = document.body.appendChild(document.createElement('div'))
    popover.setAttribute('role', 'dialog')
    const edit = popover.appendChild(document.createElement('button'))
    edit.focus()
    fireEvent.click(button('trigger-edit'))
    popover.remove()

    await user.click(await screen.findByRole('button', { name: 'event-form-close' }))

    await waitFor(() => expect(event).toHaveFocus())
    event.remove()
  })

  it('returns after the series question', async () => {
    const user = userEvent.setup()
    render(
      <CalendarClient
        date={WEEK_START}
        events={EVENTS.map((e) => (e.id === 'evt-done' ? e : { ...e, seriesId: 'series-1' }))}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
    await user.click(button('trigger-move'))

    await answer(user, 'Cancel')

    await waitFor(() => expect(button('trigger-move')).toHaveFocus())
  })

  it('goes to the date title when the fixed question outlives what asked it', async () => {
    const user = userEvent.setup()
    renderClient()
    const title = document.body.appendChild(document.createElement('button'))
    title.setAttribute('aria-label', 'Choose date, January 2026')
    const asker = document.body.appendChild(document.createElement('button'))
    asker.focus()
    const confirm = toolbar.props!.confirmFixed as (c: unknown) => Promise<boolean>
    act(() => void confirm({ action: 'delete', events: [{ title: 'Locked event' }] }))
    await screen.findByRole('alertdialog')
    asker.remove()

    await answer(user, 'Cancel')

    await waitFor(() => expect(title).toHaveFocus())
    title.remove()
  })

  it('says which event was deleted, each time', async () => {
    const user = userEvent.setup()
    renderClient()
    const said = (): HTMLElement => screen.getByText(`Deleted ${STUB_EDIT_LIB_EVENT.title}.`)
    await user.click(button('trigger-delete'))
    await answer(user, 'Delete')
    await waitFor(() => expect(said().closest('[aria-live="polite"]')).not.toBeNull())
    const first = said()

    await user.click(button('trigger-delete'))
    await answer(user, 'Delete')

    await waitFor(() => expect(said()).not.toBe(first))
  })

  it('says nothing when the delete is refused', async () => {
    const user = userEvent.setup()
    deleteEventMock.mockResolvedValue({ error: 'no' })
    renderClient()

    await user.click(button('trigger-delete'))
    await answer(user, 'Delete')

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(screen.queryByText(/^Deleted /)).toBeNull()
  })

  it('renders the line first, where the page column spaces nothing for it', () => {
    renderClient()
    act(() => toolbar.props!.onDeleted(3))

    const line = screen.getByText('Deleted 3 events.').closest('[aria-live]')!

    expect(line).toBe(line.parentElement!.firstElementChild)
    expect(line.nextElementSibling).not.toBeNull()
  })

  it('goes back to the event when its delete is refused', async () => {
    let settle: (result: unknown) => void = () => undefined
    deleteEventMock.mockReturnValue(new Promise((done) => (settle = done)))
    renderClient()
    const grid = document.body.appendChild(document.createElement('div'))
    grid.dataset.testid = 'week-calendar'
    const layer = grid.appendChild(document.createElement('div'))
    layer.dataset.chipLayer = ''
    const draw = (): HTMLElement => {
      const chip = layer.appendChild(document.createElement('div'))
      const pill = chip.appendChild(document.createElement('button'))
      pill.textContent = STUB_EDIT_LIB_EVENT.title
      return pill
    }
    draw().focus()
    fireEvent.click(button('trigger-delete'))
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
    )
    layer.replaceChildren()

    await act(async () => settle({ error: 'no' }))
    const back = draw()

    await waitFor(() => expect(back).toHaveFocus())
    grid.remove()
  })

  it.each([
    ['the dialog delete', 'trigger-delete', false],
    ['the quick delete', 'trigger-delete-just-fixed', false],
    ['a series day', 'trigger-delete', true],
  ])('goes back to the event when %s gets no answer', async (_case, trigger, repeats) => {
    let fail: () => void = () => undefined
    deleteEventMock.mockReturnValue(
      new Promise((_done, refuse) => (fail = () => refuse(new TypeError('Failed to fetch')))),
    )
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
    render(
      <CalendarClient
        date={WEEK_START}
        events={repeats ? EVENTS.map((e) => ({ ...e, seriesId: 'series-1' })) : EVENTS}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="busy"
        shareDetailsByDefault
      />,
    )
    const grid = document.body.appendChild(document.createElement('div'))
    grid.dataset.testid = 'week-calendar'
    const layer = grid.appendChild(document.createElement('div'))
    layer.dataset.chipLayer = ''
    const draw = (): HTMLElement => {
      const chip = layer.appendChild(document.createElement('div'))
      const pill = chip.appendChild(document.createElement('button'))
      pill.textContent = STUB_EDIT_LIB_EVENT.title
      return pill
    }
    draw().focus()
    fireEvent.click(button(trigger))
    if (trigger === 'trigger-delete') {
      fireEvent.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }),
      )
    }
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalled())
    layer.replaceChildren()

    await act(async () => fail())
    const back = draw()

    await waitFor(() => expect(back).toHaveFocus())

    // A click on blank space, then any change to the page: focus stays off.
    act(() => back.blur())
    await act(async () => void layer.appendChild(document.createElement('span')))
    expect(document.body).toHaveFocus()
    act(() => back.focus())

    // The server had deleted it after all: the catch-up takes the chip.
    const neighbor = document.createElement('button')
    neighbor.textContent = 'Neighbor'
    const chip = document.createElement('div')
    chip.append(neighbor)
    layer.replaceChildren(chip)

    await waitFor(() => expect(neighbor).toHaveFocus())
    expect(screen.queryByText(/^Deleted /)).toBeNull()
    grid.remove()
    vi.unstubAllGlobals()
  })

  it('says how many the selection toolbar deleted', () => {
    renderClient()

    act(() => toolbar.props!.onDeleted(3))

    expect(screen.getByText('Deleted 3 events.')).toBeInTheDocument()
  })

  it('goes to Add when the form the c shortcut opened with nothing focused closes', async () => {
    const user = userEvent.setup()
    renderClient()

    fireEvent.click(button('trigger-create-shortcut'))
    await user.click(await screen.findByRole('button', { name: 'event-form-close' }))

    expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus()
  })
})
