'use client'
import * as React from 'react'
import { Check, Pencil, Trash2 } from 'lucide-react'
import { Badge, Button, Progress } from '@/lib/ui'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from '@/components/habits/use-row-actions'
import { formatSeriesLabel, type SeriesLabelInput } from '@/lib/pattern-label'
import { FixedMark } from '@/components/common/fixed-mark'
import { ListRow } from '@/components/ui-shims/list-row'

const PERCENT_MAX = 100
const NO_TIME_SET = 'No time set'
const META_SEPARATOR = ' · '

// A 44px icon target on every row action: the library's icon Button is
// smaller (component-library#250, 44px Button). Delete once it ships.
const ROW_ACTION_CLASS = 'size-11'

/**
 * One habit row (built server-side in the page). A habit is a tracked SERIES;
 * a tracked event with no series is never its own habit.
 */
export interface HabitRow {
  readonly series: SeriesActionsRow
  /** Completed sessions in the local week (weekly-fit numerator). */
  readonly completedThisWeek: number
  /** Weekly target; null when the habit has none. */
  readonly weeklyTarget: number | null
  /** Earliest future start (ISO), or null when none is scheduled. */
  readonly nextEventIso: string | null
}

/** Serialized standalone-event row for the one-off section. */
export type OneOffEventRow = EventActionsRow

/** Serialized untracked-series row for the "Repeating events" section. */
export interface StandaloneSeriesRow extends SeriesActionsRow {
  /** Earliest future occurrence (ISO) among this series' events, or null when none. */
  readonly nextOccurrenceIso: string | null
}

/** Converts a serialized series row into `formatSeriesLabel`'s pure input shape. */
function toSeriesLabelInput(series: SeriesActionsRow): SeriesLabelInput {
  return {
    freq: series.freq,
    weekdays: series.weekdays,
    dayOfMonth: series.dayOfMonth,
    nthOrdinal: series.nthOrdinal,
    nthWeekday: series.nthWeekday,
    month: series.month,
    startMinutes: series.startMinutes,
    durationMin: series.durationMin,
    until: series.until ? new Date(series.until) : null,
  }
}

function formatDateTime(iso: string, use24h: boolean): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: !use24h,
  })
}

function fitPercent(completed: number, target: number): number {
  return Math.min(PERCENT_MAX, Math.round((completed / target) * PERCENT_MAX))
}

interface ColorDotProps {
  readonly color: string | null
}

/** The row's colour, or an equal blank so every title starts on one line. */
function ColorDot({ color }: ColorDotProps): React.JSX.Element {
  if (color === null) return <span aria-hidden className="size-3 shrink-0" />
  return (
    <span
      aria-hidden
      data-color={color}
      className="border-border inline-block size-3 shrink-0 rounded-full border"
      style={{ backgroundColor: color }}
    />
  )
}

interface SeriesMetaProps {
  readonly series: SeriesActionsRow
  readonly nextIso: string | null
  readonly use24h: boolean
}

/** "Mon/Wed/Fri · 9:00 AM · 30m · Next Jul 2, 4:00 PM" — the next part only when scheduled. */
function SeriesMeta({ series, nextIso, use24h }: SeriesMetaProps): React.JSX.Element {
  return (
    <>
      <span>{formatSeriesLabel(toSeriesLabelInput(series), use24h)}</span>
      {nextIso !== null && (
        <>
          {META_SEPARATOR}
          <span className="whitespace-nowrap">{`Next ${formatDateTime(nextIso, use24h)}`}</span>
        </>
      )}
    </>
  )
}

interface ActionLabels {
  readonly edit: string
  readonly delete: string
}

interface SeriesRowActionsProps {
  readonly series: SeriesActionsRow
  readonly labels: ActionLabels
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
  readonly autoOpenEdit?: boolean
}

function SeriesRowActions({
  series,
  labels,
  use24h,
  shareDetailsByDefault,
  autoOpenEdit,
}: SeriesRowActionsProps): React.JSX.Element {
  const { openEdit, openDelete, dialogs } = useSeriesActions({
    series,
    use24h,
    shareDetailsByDefault,
    initialEditOpen: autoOpenEdit,
  })
  return (
    <div className="flex shrink-0 items-center">
      <Button
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={labels.edit}
        onClick={openEdit}
      >
        <Pencil className="h-4 w-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={labels.delete}
        onClick={openDelete}
      >
        <Trash2 className="h-4 w-4" aria-hidden />
      </Button>
      {dialogs}
    </div>
  )
}

interface ListDisplayProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for blocks added in an edit. */
  readonly shareDetailsByDefault?: boolean
}

const LIST_CLASS = 'divide-border divide-y'

// ── Habits ───────────────────────────────────────────────────────────────────

interface WeeklyFitProps {
  /** Names the progress bar, so each row's bar is distinguishable to a screen reader. */
  readonly title: string
  readonly completed: number
  readonly target: number | null
}

function WeeklyFit({ title, completed, target }: WeeklyFitProps): React.JSX.Element {
  if (target === null) {
    return <span className="text-xs whitespace-nowrap tabular-nums">{`${completed} done`}</span>
  }
  return (
    // Phones: "2 of 3" then the bar, one line under the title. From sm: a
    // right-aligned stack beside the row actions.
    <div className="flex items-center gap-2 sm:w-14 sm:flex-col sm:items-end sm:gap-1">
      <span className="text-xs whitespace-nowrap tabular-nums">
        {completed} of {target}
      </span>
      <Progress
        className="w-24 sm:w-full"
        value={fitPercent(completed, target)}
        aria-label={`${title}: ${completed} of ${target} sessions this week`}
      />
    </div>
  )
}

interface HabitListProps extends ListDisplayProps {
  readonly items: readonly HabitRow[]
  /** Series id from the `?edit=` deep link — auto-opens that habit's edit dialog. */
  readonly initialEditId?: string | null
}

export function HabitList({
  items,
  use24h = false,
  initialEditId = null,
  shareDetailsByDefault = false,
}: HabitListProps): React.JSX.Element {
  return (
    <ul className={LIST_CLASS}>
      {items.map((row) => {
        const { series } = row
        return (
          <ListRow
            key={series.id}
            leading={<ColorDot color={series.color} />}
            title={series.title}
            titleSuffix={series.fixed ? <FixedMark /> : undefined}
            meta={<SeriesMeta series={series} nextIso={row.nextEventIso} use24h={use24h} />}
            aside={
              <WeeklyFit
                title={series.title}
                completed={row.completedThisWeek}
                target={row.weeklyTarget}
              />
            }
            trailing={
              <SeriesRowActions
                series={series}
                labels={{
                  edit: `Edit habit: ${series.title}`,
                  delete: `Delete habit: ${series.title}`,
                }}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
                // The ?edit= deep link names the habit's series id.
                autoOpenEdit={series.id === initialEditId}
              />
            }
          />
        )
      })}
    </ul>
  )
}

// ── Repeating events (untracked series) ──────────────────────────────────────

interface SeriesListProps extends ListDisplayProps {
  readonly items: readonly StandaloneSeriesRow[]
}

export function SeriesList({
  items,
  use24h = false,
  shareDetailsByDefault = false,
}: SeriesListProps): React.JSX.Element {
  return (
    <ul className={LIST_CLASS}>
      {items.map((series) => (
        <ListRow
          key={series.id}
          leading={<ColorDot color={series.color} />}
          title={series.title}
          titleSuffix={series.fixed ? <FixedMark /> : undefined}
          meta={<SeriesMeta series={series} nextIso={series.nextOccurrenceIso} use24h={use24h} />}
          trailing={
            <SeriesRowActions
              series={series}
              labels={{
                edit: `Edit series: ${series.title}`,
                delete: `Delete series: ${series.title}`,
              }}
              use24h={use24h}
              shareDetailsByDefault={shareDetailsByDefault}
            />
          }
        />
      ))}
    </ul>
  )
}

// ── One-off events ───────────────────────────────────────────────────────────

interface EventRowActionsProps {
  readonly row: OneOffEventRow
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
}

function EventRowActions({
  row,
  use24h,
  shareDetailsByDefault,
}: EventRowActionsProps): React.JSX.Element {
  const { completeLabel, isPending, handleComplete, openEdit, openDelete, dialogs } =
    useEventActions({ event: row, use24h, shareDetailsByDefault })
  return (
    <div className="flex shrink-0 items-center">
      <Button
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={`${completeLabel}: ${row.title}`}
        onClick={handleComplete}
        disabled={isPending}
      >
        <Check className="h-4 w-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={`Edit event: ${row.title}`}
        onClick={openEdit}
      >
        <Pencil className="h-4 w-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={ROW_ACTION_CLASS}
        aria-label={`Delete event: ${row.title}`}
        onClick={openDelete}
      >
        <Trash2 className="h-4 w-4" aria-hidden />
      </Button>
      {dialogs}
    </div>
  )
}

interface OneOffEventListProps extends ListDisplayProps {
  readonly items: readonly OneOffEventRow[]
}

export function OneOffEventList({
  items,
  use24h = false,
  shareDetailsByDefault = false,
}: OneOffEventListProps): React.JSX.Element {
  return (
    <ul className={LIST_CLASS}>
      {items.map((row) => (
        <ListRow
          key={row.id}
          leading={<ColorDot color={row.color} />}
          title={row.title}
          titleSuffix={
            <>
              {row.fixed && <FixedMark />}
              {/* Pending is every event's starting state; only completion earns a badge. */}
              {row.status === 'completed' && (
                <Badge
                  variant="outline"
                  className="bg-accent-subtle text-accent-subtle-foreground border-transparent"
                >
                  completed
                </Badge>
              )}
            </>
          }
          meta={
            <span className="whitespace-nowrap">
              {row.startAt === null ? NO_TIME_SET : formatDateTime(row.startAt, use24h)}
            </span>
          }
          trailing={
            <EventRowActions
              row={row}
              use24h={use24h}
              shareDetailsByDefault={shareDetailsByDefault}
            />
          }
        />
      ))}
    </ul>
  )
}
