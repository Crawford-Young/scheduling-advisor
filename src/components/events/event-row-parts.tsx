'use client'
// The pieces of an Events entry (`event-card.tsx`, one responsive DOM). Each
// entry's state and wiring live in one hook per kind (`useSeriesEntry`,
// `useOneOffEntry`), and every label, line and control is one component here,
// so the card only decides where each one sits.
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Check, ListPlus, Pencil, Trash2 } from 'lucide-react'
import { Badge, Progress, Spinner, Switch, eventColorVariants, toast } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from '@/components/habits/use-row-actions'
import { FixedMark } from '@/components/common/fixed-mark'
import { knownColor } from '@/components/templates/template-color'
import { startShownIn } from '@/lib/all-day-span'
import { seriesRowWords } from '@/lib/series-pattern-words'
import { ALL_DAY_LABEL } from '@/lib/session-plan-format'
import { cn } from '@/lib/utils'
import { useRefreshWhenReachable } from '@/hooks/use-refresh-when-reachable'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED } from '@/lib/action-error-notice'
import { updateEvent } from '@/server/actions/events'
import { updateSeries } from '@/server/actions/series'
import { useAddToSeries } from './add-to-series-context'
import type { EventListRowData, SeriesListRowData } from './event-table-rows'

const PERCENT_MAX = 100
const DAY_MS = 86_400_000
/** A start fewer calendar days ahead than this is named by its weekday. */
const WEEKDAY_NAMED_DAYS = 7
/** About 11 months: a start further ahead names its year, or its month reads as this year's. */
const YEAR_NAMED_AFTER_DAYS = 335
const NO_TIME_SET = 'No time set'
const ALL_DAY_SUFFIX = ', all day'
const NO_EVENTS_YET = 'No events yet'
const SINGLE_WEEK = 1

export const ONE_OFF_TYPE_LABEL = 'One-off'

// A 44px icon target on every row action: the library's icon Button is
// smaller (component-library#250, 44px Button). Delete once it ships.
const ROW_ACTION_CLASS = 'size-11'
export const MUTED_LINE_CLASS = 'text-muted-foreground text-xs'

export interface EntryDisplayProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h: boolean
  /** Account default for the Shared flag of blocks added in an edit dialog. */
  readonly shareDetailsByDefault: boolean
  /**
   * The viewer's IANA zone (the page's `getViewerTimeZone`): every time is
   * printed in it, so the server render and the browser's hydration agree.
   */
  readonly timeZone: string
  /** Told when marking a one-off complete (or pending again) has been saved. */
  readonly onCompleteSaved?: (event: EventActionsRow, completed: boolean) => void
  /** Told when a row's series or one-off has been deleted; no `title` when it only may have been. */
  readonly onDeleted?: (kind: 'series' | 'event', id: string, title?: string) => void
}

function yearIn(instant: Date, timeZone: string): string {
  return instant.toLocaleString('en-US', { year: 'numeric', timeZone })
}

/** A date names its year only when that isn't the current one. */
function yearOption(start: Date, timeZone: string): 'numeric' | undefined {
  return yearIn(start, timeZone) === yearIn(new Date(), timeZone) ? undefined : 'numeric'
}

/**
 * "Mar 5, 1:30 PM" in `timeZone`, as every Events row prints its start; a start
 * in another year than now names it ("Mar 5, 2027, 1:30 PM").
 */
export function formatDateTime(iso: string, use24h: boolean, timeZone: string): string {
  const start = new Date(iso)
  return start.toLocaleString('en-US', {
    year: yearOption(start, timeZone),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: !use24h,
    timeZone,
  })
}

interface RowEvent {
  readonly startAt: string
  readonly endAt: string | null
  readonly allDay: boolean
}

/** An event's start as `formatDateTime` prints it, or its own first day: "Mar 5 · All day". */
export function formatEventStart(event: RowEvent, use24h: boolean, timeZone: string): string {
  if (!event.allDay) return formatDateTime(event.startAt, use24h, timeZone)
  const endAt = event.endAt === null ? null : new Date(event.endAt)
  const start = startShownIn(timeZone, { startAt: new Date(event.startAt), endAt, allDay: true })
  const day = start.toLocaleDateString('en-US', {
    year: yearOption(start, timeZone),
    month: 'short',
    day: 'numeric',
    timeZone,
  })
  return `${day} · ${ALL_DAY_LABEL}`
}

function fitPercent(completed: number, target: number): number {
  return Math.min(PERCENT_MAX, Math.round((completed / target) * PERCENT_MAX))
}

function streakLabel(weeks: number): string {
  if (weeks === 0) return 'No streak yet'
  return weeks === SINGLE_WEEK ? '1-week streak' : `${weeks}-week streak`
}

interface ActionFailure {
  readonly error: unknown
}

type ActionResult = ActionFailure | object

/**
 * The track switch's state: flips at once (optimistic) while the save runs,
 * refreshes the page on success, and on a refusal toasts and falls back to
 * the server value (the optimistic state ends with the transition). A tab on
 * an older build shows the shared update notice and falls back the same way,
 * as does a request that got no answer, with the shared unconfirmed one.
 */
function useTrackToggle(
  title: string,
  tracked: boolean,
  save: (tracked: boolean) => Promise<ActionResult>,
): readonly [boolean, (next: boolean) => void] {
  const router = useRouter()
  const [optimisticTracked, setOptimisticTracked] = React.useOptimistic(tracked)
  const catchUp = useRefreshWhenReachable(() => React.startTransition(() => router.refresh()))

  function toggle(next: boolean): void {
    React.startTransition(async () => {
      setOptimisticTracked(next)
      const result = await save(next).catch(noticeUnconfirmed)
      if (result === NOTICED) return
      if (result === UNCONFIRMED) {
        catchUp()
        return
      }
      if ('error' in result) {
        toast.error(`Could not update tracking for ${title}`)
        return
      }
      router.refresh()
    })
  }

  return [optimisticTracked, toggle]
}

interface EntryActions {
  readonly openEdit: () => void
  readonly openDelete: () => void
  /** The entry's edit and delete dialogs, mounted wherever its actions are. */
  readonly dialogs: React.ReactNode
}

export interface SeriesEntry extends EntryActions {
  /** A save or delete is running: the Delete button waits (#258). */
  readonly isPending: boolean
  readonly tracked: boolean
  readonly toggleTracked: (next: boolean) => void
  /** The repeat pattern in words (`describeSeriesPattern`, cybond-specs#46). */
  readonly pattern: string
  /** Each time of the day with its length (`seriesRowWords`). */
  readonly times: readonly string[]
  /** The clock the times are on, when that is not the viewer's. */
  readonly zoneNote: string | null
  /** The variant count and the end date. */
  readonly notes: readonly string[]
  /** The delete question is waiting for what it says of the series. */
  readonly isCheckingDelete: boolean
}

/** A series entry's tracking, pattern and edit/delete wiring. */
export function useSeriesEntry(
  row: SeriesListRowData,
  { use24h, shareDetailsByDefault, onDeleted }: EntryDisplayProps,
): SeriesEntry {
  const { series, zoneNote } = row
  const [tracked, toggleTracked] = useTrackToggle(series.title, series.tracked, (next) =>
    updateSeries({ id: series.id, tracked: next }),
  )
  // The dialogs edit what the entry shows, so a save mid-toggle keeps the new tracking.
  const shown: SeriesActionsRow = { ...series, tracked }
  const { isPending, isCheckingDelete, openEdit, openDelete, dialogs } = useSeriesActions({
    series: shown,
    use24h,
    shareDetailsByDefault,
    onDeleted: (unanswered) =>
      onDeleted?.('series', series.id, unanswered ? undefined : series.title),
  })
  const dated = { ...series, until: series.until === null ? null : new Date(series.until) }
  const words = seriesRowWords(dated, use24h)
  return {
    tracked,
    toggleTracked,
    isPending,
    isCheckingDelete,
    pattern: words.days,
    times: words.times,
    zoneNote,
    notes: words.notes,
    openEdit,
    openDelete,
    dialogs,
  }
}

export interface OneOffEntry extends EntryActions {
  readonly id: string
  readonly tracked: boolean
  readonly toggleTracked: (next: boolean) => void
  /** The start in full ("No time set" when it has none). */
  readonly when: string
  /** The start as the slim line has room for (`shortStartLabel`). */
  readonly shortWhen: string
  readonly isCompleted: boolean
  readonly completeLabel: string
  readonly isPending: boolean
  readonly handleComplete: () => void
  /** Opens "Add to series" for this event; null when it can't be added to one. */
  readonly addToSeries: (() => void) | null
}

/** A one-off entry's tracking, start and complete/edit/delete wiring. */
export function useOneOffEntry(
  row: EventListRowData,
  { use24h, shareDetailsByDefault, timeZone, onCompleteSaved, onDeleted }: EntryDisplayProps,
): OneOffEntry {
  const { event } = row
  const add = useAddToSeries()
  const [tracked, toggleTracked] = useTrackToggle(event.title, row.tracked, (next) =>
    updateEvent({ id: event.id, tracked: next }),
  )
  const { completeLabel, isPending, handleComplete, openEdit, openDelete, dialogs } =
    useEventActions({
      event,
      tracked,
      use24h,
      shareDetailsByDefault,
      onCompleteSaved,
      onDeleted: (unanswered) =>
        onDeleted?.('event', event.id, unanswered ? undefined : event.title),
    })
  const timed = event.startAt === null ? null : { ...event, startAt: event.startAt }
  return {
    id: event.id,
    tracked,
    toggleTracked,
    when: timed === null ? NO_TIME_SET : formatEventStart(timed, use24h, timeZone),
    shortWhen: timed === null ? NO_TIME_SET : shortStartLabel(timed, use24h, timeZone),
    isCompleted: event.status === 'completed',
    completeLabel,
    isPending,
    handleComplete,
    addToSeries: add?.addable.has(event.id) ? () => add.openAdd(event.id) : null,
    openEdit,
    openDelete,
    dialogs,
  }
}

type NextStart = Pick<SeriesListRowData, 'nextStartIso' | 'nextAllDayEndIso'>

/** "Next <date>" for a series' next occurrence in `timeZone`, or null when none is scheduled. */
export function nextStartLabel(row: NextStart, use24h: boolean, timeZone: string): string | null {
  const { nextStartIso: startAt, nextAllDayEndIso: endAt } = row
  if (startAt === null) return null
  return `Next ${formatEventStart({ startAt, endAt, allDay: endAt !== null }, use24h, timeZone)}`
}

/** The calendar day `instant` falls on in `timeZone`, as a day number. */
function dayNumberIn(instant: Date, timeZone: string): number {
  return Date.parse(instant.toLocaleDateString('en-CA', { timeZone })) / DAY_MS
}

/**
 * A start as the slim line has room for: "Thu 10:00 AM" within the coming week
 * ("Thu, all day"), else its date and time ("Mar 5, 10:00 AM"; "Mar 5, all day").
 * A timed start already past, earlier today included, is a date, never a bare weekday.
 * The year is named for an earlier year, or a start about 11 months or more ahead.
 */
function shortStartLabel(event: RowEvent, use24h: boolean, timeZone: string): string {
  const endAt = event.endAt === null ? null : new Date(event.endAt)
  const start = startShownIn(timeZone, {
    startAt: new Date(event.startAt),
    endAt,
    allDay: event.allDay,
  })
  const now = new Date()
  const away = dayNumberIn(start, timeZone) - dayNumberIn(now, timeZone)
  const time: Intl.DateTimeFormatOptions = event.allDay
    ? {}
    : { hour: 'numeric', minute: '2-digit', hour12: !use24h }
  const allDay = event.allDay ? ALL_DAY_SUFFIX : ''
  // An all-day start is its midnight, so today's counts as still to come.
  const ahead = event.allDay ? away >= 0 : start >= now
  if (ahead && away < WEEKDAY_NAMED_DAYS) {
    const weekday = start.toLocaleDateString('en-US', { weekday: 'short', timeZone })
    return event.allDay
      ? `${weekday}${allDay}`
      : `${weekday} ${start.toLocaleTimeString('en-US', { ...time, timeZone })}`
  }
  const namesYear =
    away > YEAR_NAMED_AFTER_DAYS || Number(yearIn(start, timeZone)) < Number(yearIn(now, timeZone))
  const date = start.toLocaleString('en-US', {
    year: namesYear ? 'numeric' : undefined,
    month: 'short',
    day: 'numeric',
    ...time,
    timeZone,
  })
  return `${date}${allDay}`
}

/** "Next <start>" as `shortStartLabel` prints it, or null when none is scheduled. */
export function shortNextLabel(row: NextStart, use24h: boolean, timeZone: string): string | null {
  const { nextStartIso: startAt, nextAllDayEndIso: endAt } = row
  if (startAt === null) return null
  return `Next ${shortStartLabel({ startAt, endAt, allDay: endAt !== null }, use24h, timeZone)}`
}

/** "12 upcoming · 34 past": the sessions a series' expanded list holds in each direction. */
export function sessionCountLabel(upcoming: number, past: number): string {
  return upcoming + past === 0 ? NO_EVENTS_YET : `${upcoming} upcoming · ${past} past`
}

interface SeriesPatternLineProps {
  readonly title: string
  readonly entry: SeriesEntry
  readonly className?: string
}

/** A dot held to what it follows, so no line starts with one. */
const TRAILING_DOT = '\u00a0·'

interface LinePiece {
  readonly text: string
  readonly className?: string
}

/** What follows the days on the line, in order; `seriesTimePieces` words a time as "time · length". */
function linePieces({ times, zoneNote, notes }: SeriesEntry): readonly LinePiece[] {
  const [firstTime, ...otherTimes] = times
  const [time, length] = firstTime!.split(' · ')
  const whole = 'whitespace-nowrap'
  const pieces: LinePiece[] = [{ text: time!, className: whole }, { text: length! }]
  if (otherTimes.length > 0) {
    pieces.push({ text: `+${otherTimes.length} more`, className: whole })
  }
  if (zoneNote !== null) pieces.push({ text: zoneNote, className: whole })
  if (notes.length > 0) {
    // Alone may these be cut: a box of their own takes a new line before it ends in "…".
    pieces.push({
      text: notes.join(' · '),
      className: 'inline-block max-w-full truncate align-bottom',
    })
  }
  return pieces
}

/**
 * "Every weekday · 9:00 AM · 30m": the days, the first time and its length, "+N more" for the
 * other times, the zone note, the variant count and the end date. It is wrapping text: what has
 * no room goes to the next line, and only the variant count and end date can end in an ellipsis.
 * A screen reader gets every time in full instead. The words open the series in place, as the
 * row's Edit does (a link to `/events?edit=` would drop the list's search, filters and scroll).
 * The name adds the title, so two rows that repeat alike name different buttons.
 */
export function SeriesPatternLine({
  title,
  entry,
  className,
}: SeriesPatternLineProps): React.JSX.Element {
  const { times, zoneNote, notes } = entry
  const pieces = linePieces(entry)
  const full = [...times, ...(zoneNote === null ? [] : [zoneNote]), ...notes].join(' · ')
  return (
    <div
      className={cn(
        'flex min-w-0 items-center text-xs xl:relative xl:min-h-11 xl:text-sm',
        className,
      )}
    >
      <p className="min-w-0 wrap-anywhere">
        {/* The name starts with the visible words (label in name). The 44px hit area is laid
            over the words, which keep their line's height. From xl it is the row's own line:
            centred on wrapped words it would take presses meant for the row above. */}
        <button
          type="button"
          onClick={entry.openEdit}
          aria-label={`${entry.pattern}: ${title}`}
          className="focus-visible:ring-ring relative max-w-full cursor-pointer rounded-sm text-left after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 focus-visible:ring-2 focus-visible:outline-none xl:static xl:after:inset-y-0 xl:after:h-auto xl:after:translate-y-0"
        >
          <span className="underline underline-offset-4">{entry.pattern}</span>
          <span aria-hidden>{TRAILING_DOT}</span>
        </button>{' '}
        <span aria-hidden title={`${entry.pattern} · ${full}`}>
          {pieces.map(({ text, className: pieceClass }, index) => (
            <React.Fragment key={index}>
              <span className={pieceClass}>{text}</span>
              {index < pieces.length - 1 && `${TRAILING_DOT} `}
            </React.Fragment>
          ))}
        </span>
      </p>
      <span className="sr-only">{` · ${full}`}</span>
    </div>
  )
}

interface TrackSwitchProps {
  readonly title: string
  readonly checked: boolean
  readonly onCheckedChange: (next: boolean) => void
}

export function TrackSwitch({
  title,
  checked,
  onCheckedChange,
}: TrackSwitchProps): React.JSX.Element {
  const id = React.useId()
  return (
    // The 20px switch sits in a 44px label, so the whole label is the target.
    <label
      htmlFor={id}
      title="Track"
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center"
    >
      <span className="sr-only">{`Track ${title}`}</span>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  )
}

interface ColorDotProps {
  readonly color: string | null
}

export function ColorDot({ color }: ColorDotProps): React.JSX.Element {
  return (
    <span
      aria-hidden
      className={cn(
        eventColorVariants({ color: knownColor(color) }),
        'border-border inline-block size-3 shrink-0 rounded-full border p-0 text-xs',
      )}
    />
  )
}

interface FixedSuffixProps {
  readonly fixed: boolean
}

export function SeriesTitleSuffix({ fixed }: FixedSuffixProps): React.JSX.Element | null {
  return fixed ? <FixedMark /> : null
}

interface OneOffTitleSuffixProps extends FixedSuffixProps {
  readonly isCompleted: boolean
}

export function OneOffTitleSuffix({
  fixed,
  isCompleted,
}: OneOffTitleSuffixProps): React.JSX.Element {
  return (
    <>
      {fixed && <FixedMark />}
      {/* Pending is every event's starting state; only completion earns a badge. */}
      {isCompleted && (
        <Badge
          variant="outline"
          className="bg-accent-subtle text-accent-subtle-foreground border-transparent"
        >
          completed
        </Badge>
      )}
    </>
  )
}

interface SeriesProgressProps {
  readonly title: string
  readonly completed: number
  readonly target: number | null
  readonly streak: number
  readonly className?: string
}

export function SeriesProgress({
  title,
  completed,
  target,
  streak,
  className,
}: SeriesProgressProps): React.JSX.Element {
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      {target === null ? (
        <span className="text-xs tabular-nums">{`${completed} done`}</span>
      ) : (
        <>
          <span className="text-xs tabular-nums">{`${completed} of ${target}`}</span>
          <Progress
            // The default track is the card's own colour in dark.
            className="bg-border"
            value={fitPercent(completed, target)}
            aria-label={`${title}: ${completed} of ${target} sessions this week`}
          />
        </>
      )}
      <span className={MUTED_LINE_CLASS}>{streakLabel(streak)}</span>
    </div>
  )
}

const TRACKING_TEXT_CLASS = 'text-xs whitespace-nowrap tabular-nums'

interface SeriesTrackingProps {
  readonly row: SeriesListRowData
  readonly tracked: boolean
}

/** A tracked series' week on its line; the switch alone says one is not tracked. */
export function SeriesTracking({ row, tracked }: SeriesTrackingProps): React.JSX.Element | null {
  if (!tracked) return null
  const target = row.series.weeklyTarget
  const done = row.completedThisWeek
  return (
    <span className={TRACKING_TEXT_CLASS} title="This week">
      {target === null ? `${done} done` : `${done} of ${target}`}
      <span className="sr-only"> this week</span>
    </span>
  )
}

interface OneOffTrackingProps {
  readonly tracked: boolean
  readonly isCompleted: boolean
}

/** A one-off is done once or not at all: no weekly fit, no streak. */
export function OneOffTracking({
  tracked,
  isCompleted,
}: OneOffTrackingProps): React.JSX.Element | null {
  if (!tracked) return null
  return <span className={TRACKING_TEXT_CLASS}>{isCompleted ? 'Done' : 'Not done'}</span>
}

interface IconActionProps {
  /** The verb alone, for the tooltip. */
  readonly tooltip: string
  readonly label: string
  readonly onClick: () => void
  /** Still working on the press: it stays enabled, so focus stays on it. */
  readonly busy?: boolean
  /** A save is running: looks and acts disabled, but keeps its focus. */
  readonly saving?: boolean
  /** Names the event, so the list can find this button again once the row has moved. */
  readonly completes?: string
  readonly children: React.ReactNode
}

function IconAction({
  tooltip,
  label,
  onClick,
  busy,
  saving,
  completes,
  children,
}: IconActionProps): React.JSX.Element {
  return (
    <IconTooltip label={tooltip}>
      <HeldButton
        busy={saving}
        data-complete-id={completes}
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={label}
        onClick={onClick}
        aria-busy={busy}
      >
        {children}
      </HeldButton>
    </IconTooltip>
  )
}

interface ActionsProps {
  readonly title: string
  readonly className?: string
}

/** Edit and delete for a series, with its dialogs. */
export function SeriesActions({
  title,
  entry,
  className,
}: ActionsProps & { readonly entry: SeriesEntry }): React.JSX.Element {
  return (
    <div className={cn('flex justify-end max-[20rem]:flex-wrap', className)}>
      <IconAction tooltip="Edit" label={`Edit series: ${title}`} onClick={entry.openEdit}>
        <Pencil className="h-4 w-4" aria-hidden />
      </IconAction>
      <IconAction
        tooltip="Delete"
        label={`Delete series: ${title}`}
        onClick={entry.openDelete}
        saving={entry.isPending}
        busy={entry.isCheckingDelete}
      >
        {/* The press lands on the button: these two swap as it lands (a second
            press drops the waiting question), and a swapped target gets no click. */}
        {entry.isCheckingDelete ? (
          <Spinner size="sm" aria-hidden="true" className="pointer-events-none" />
        ) : (
          <Trash2 className="pointer-events-none h-4 w-4" aria-hidden />
        )}
      </IconAction>
      {entry.dialogs}
    </div>
  )
}

/** Add to series (when it can be), complete, edit and delete for a one-off, with its dialogs. */
export function OneOffActions({
  title,
  entry,
  className,
}: ActionsProps & { readonly entry: OneOffEntry }): React.JSX.Element {
  return (
    <div className={cn('flex justify-end max-[20rem]:flex-wrap', className)}>
      {entry.addToSeries !== null && (
        <IconAction
          tooltip="Add to series"
          label={`Add to series: ${title}`}
          onClick={entry.addToSeries}
        >
          <ListPlus className="h-4 w-4" aria-hidden />
        </IconAction>
      )}
      <IconAction
        tooltip={entry.completeLabel}
        label={`${entry.completeLabel}: ${title}`}
        onClick={entry.handleComplete}
        saving={entry.isPending}
        completes={entry.id}
      >
        <Check className="h-4 w-4" aria-hidden />
      </IconAction>
      <IconAction tooltip="Edit" label={`Edit event: ${title}`} onClick={entry.openEdit}>
        <Pencil className="h-4 w-4" aria-hidden />
      </IconAction>
      <IconAction
        tooltip="Delete"
        label={`Delete event: ${title}`}
        onClick={entry.openDelete}
        saving={entry.isPending}
      >
        <Trash2 className="h-4 w-4" aria-hidden />
      </IconAction>
      {entry.dialogs}
    </div>
  )
}
