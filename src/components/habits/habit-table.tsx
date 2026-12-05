'use client'
import * as React from 'react'
import { Check, Pencil, Trash2 } from 'lucide-react'
import { Badge, Button, DataTable, Progress, type ColumnDef } from '@/lib/ui'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from '@/components/habits/use-row-actions'
import { formatSeriesLabel, type SeriesLabelInput } from '@/lib/pattern-label'
import { FixedMark } from '@/components/common/fixed-mark'

const PERCENT_MAX = 100
const NO_NEXT_EVENT = '—'
const NO_TIME_SET = 'No time set'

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

function habitPattern(row: HabitRow, use24h: boolean): string {
  return formatSeriesLabel(toSeriesLabelInput(row.series), use24h)
}

function fitPercent(completed: number, target: number): number {
  return Math.min(PERCENT_MAX, Math.round((completed / target) * PERCENT_MAX))
}

interface ColorDotProps {
  readonly color: string | null
}

function ColorDot({ color }: ColorDotProps): React.JSX.Element | null {
  if (color === null) return null
  return (
    <span
      aria-hidden
      data-color={color}
      className="border-border inline-block size-3 shrink-0 rounded-full border"
      style={{ backgroundColor: color }}
    />
  )
}

interface TitleCellProps {
  readonly title: string
  readonly color: string | null
  readonly fixed: boolean
}

/** Color dot, title and, on a fixed row, the lock — one tight `gap-2` group. */
function TitleCell({ title, color, fixed }: TitleCellProps): React.JSX.Element {
  return (
    <span className="flex min-w-[12rem] items-center gap-2">
      <ColorDot color={color} />
      <span className="max-w-[16rem] min-w-0 truncate">{title}</span>
      {fixed && <FixedMark />}
    </span>
  )
}

// ── Habits table ─────────────────────────────────────────────────────────────

interface WeeklyFitCellProps {
  /** Names the progress bar, so each row's bar is distinguishable to a screen reader. */
  readonly title: string
  readonly completed: number
  readonly target: number | null
}

function WeeklyFitCell({ title, completed, target }: WeeklyFitCellProps): React.JSX.Element {
  if (target === null) {
    return <span className="whitespace-nowrap">{`${completed} done`}</span>
  }
  return (
    <div className="flex min-w-[8rem] flex-col gap-1">
      <span className="whitespace-nowrap">
        {completed} of {target}
      </span>
      <Progress
        value={fitPercent(completed, target)}
        aria-label={`${title}: ${completed} of ${target} sessions this week`}
      />
    </div>
  )
}

interface HabitRowActionsProps {
  readonly row: HabitRow
  readonly use24h?: boolean
  readonly shareDetailsByDefault?: boolean
  readonly autoOpenEdit: boolean
}

function HabitRowActions({
  row,
  use24h,
  shareDetailsByDefault,
  autoOpenEdit,
}: HabitRowActionsProps): React.JSX.Element {
  const { title } = row.series
  return (
    <SeriesRowActions
      series={row.series}
      use24h={use24h}
      shareDetailsByDefault={shareDetailsByDefault}
      autoOpenEdit={autoOpenEdit}
      labels={{ edit: `Edit habit: ${title}`, delete: `Delete habit: ${title}` }}
    />
  )
}

function buildHabitColumns(
  use24h: boolean,
  initialEditId: string | null,
  shareDetailsByDefault: boolean,
): ColumnDef<HabitRow>[] {
  return [
    {
      id: 'title',
      accessorFn: (row) => row.series.title,
      header: 'Title',
      cell: ({ row }) => (
        <TitleCell
          title={row.original.series.title}
          color={row.original.series.color}
          fixed={row.original.series.fixed}
        />
      ),
    },
    {
      id: 'pattern',
      accessorFn: (row) => habitPattern(row, use24h),
      header: 'Pattern',
      cell: ({ row }) => (
        <span className="text-sm whitespace-nowrap">{habitPattern(row.original, use24h)}</span>
      ),
    },
    {
      id: 'week',
      accessorFn: (row) => row.completedThisWeek,
      header: 'This week',
      cell: ({ row }) => (
        <WeeklyFitCell
          title={row.original.series.title}
          completed={row.original.completedThisWeek}
          target={row.original.weeklyTarget}
        />
      ),
    },
    {
      id: 'next',
      accessorFn: (row) => row.nextEventIso ?? undefined,
      header: 'Next event',
      sortUndefined: 'last',
      cell: ({ row }) => (
        <span className="whitespace-nowrap">
          {row.original.nextEventIso === null
            ? NO_NEXT_EVENT
            : formatDateTime(row.original.nextEventIso, use24h)}
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      enableSorting: false,
      cell: ({ row }) => (
        <HabitRowActions
          row={row.original}
          use24h={use24h}
          shareDetailsByDefault={shareDetailsByDefault}
          // The ?edit= deep link names the habit's series id.
          autoOpenEdit={row.original.series.id === initialEditId}
        />
      ),
    },
  ]
}

interface HabitTableProps {
  readonly items: readonly HabitRow[]
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Series id from the `?edit=` deep link — auto-opens that habit's edit dialog. */
  readonly initialEditId?: string | null
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for blocks added in an edit. */
  readonly shareDetailsByDefault?: boolean
}

export function HabitTable({
  items,
  use24h,
  initialEditId,
  shareDetailsByDefault,
}: HabitTableProps): React.JSX.Element {
  const columns = React.useMemo(
    () => buildHabitColumns(use24h ?? false, initialEditId ?? null, shareDetailsByDefault ?? false),
    [use24h, initialEditId, shareDetailsByDefault],
  )
  return <DataTable columns={columns} data={[...items]} />
}

// ── One-off events table ──────────────────────────────────────────────────────

const STATUS_BADGE_CLASS: Record<OneOffEventRow['status'], string | undefined> = {
  pending: undefined,
  completed: 'border-transparent bg-accent-subtle text-accent-subtle-foreground',
}

interface ActionLabels {
  readonly edit: string
  readonly delete: string
}

/** Row icon buttons name their item, so each is distinguishable out of context. */
function seriesLabels(title: string): ActionLabels {
  return { edit: `Edit series: ${title}`, delete: `Delete series: ${title}` }
}

interface EventRowActionsProps {
  readonly row: OneOffEventRow
  readonly use24h?: boolean
  readonly shareDetailsByDefault?: boolean
}

function EventRowActions({
  row,
  use24h,
  shareDetailsByDefault,
}: EventRowActionsProps): React.JSX.Element {
  const { completeLabel, isPending, handleComplete, openEdit, openDelete, dialogs } =
    useEventActions({ event: row, use24h, shareDetailsByDefault })
  return (
    <div className="flex items-center gap-1 whitespace-nowrap">
      <Button
        variant="ghost"
        size="icon"
        aria-label={`${completeLabel}: ${row.title}`}
        onClick={handleComplete}
        disabled={isPending}
      >
        <Check className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Edit event: ${row.title}`}
        onClick={openEdit}
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Delete event: ${row.title}`}
        onClick={openDelete}
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden />
      </Button>
      {dialogs}
    </div>
  )
}

function buildEventColumns(
  use24h: boolean,
  shareDetailsByDefault: boolean,
): ColumnDef<OneOffEventRow>[] {
  return [
    {
      accessorKey: 'title',
      header: 'Title',
      cell: ({ row }) => (
        <TitleCell
          title={row.original.title}
          color={row.original.color}
          fixed={row.original.fixed}
        />
      ),
    },
    {
      id: 'when',
      accessorFn: (row) => row.startAt ?? undefined,
      header: 'When',
      sortUndefined: 'last',
      cell: ({ row }) => (
        <span className="whitespace-nowrap">
          {row.original.startAt === null
            ? NO_TIME_SET
            : formatDateTime(row.original.startAt, use24h)}
        </span>
      ),
    },
    {
      accessorKey: 'status',
      header: 'Status',
      cell: ({ row }) => (
        <Badge variant="outline" className={STATUS_BADGE_CLASS[row.original.status]}>
          {row.original.status}
        </Badge>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      enableSorting: false,
      cell: ({ row }) => (
        <EventRowActions
          row={row.original}
          use24h={use24h}
          shareDetailsByDefault={shareDetailsByDefault}
        />
      ),
    },
  ]
}

interface OneOffEventsTableProps {
  readonly items: readonly OneOffEventRow[]
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for blocks added in an edit. */
  readonly shareDetailsByDefault?: boolean
}

export function OneOffEventsTable({
  items,
  use24h,
  shareDetailsByDefault,
}: OneOffEventsTableProps): React.JSX.Element {
  const columns = React.useMemo(
    () => buildEventColumns(use24h ?? false, shareDetailsByDefault ?? false),
    [use24h, shareDetailsByDefault],
  )
  return <DataTable columns={columns} data={[...items]} />
}

// ── Untracked series table ("Repeating events" section) ───────────────────────

interface SeriesRowActionsProps {
  readonly series: SeriesActionsRow
  readonly use24h?: boolean
  readonly shareDetailsByDefault?: boolean
  readonly autoOpenEdit?: boolean
  readonly labels?: ActionLabels
}

function SeriesRowActions({
  series,
  use24h,
  shareDetailsByDefault,
  autoOpenEdit,
  labels = seriesLabels(series.title),
}: SeriesRowActionsProps): React.JSX.Element {
  const { openEdit, openDelete, dialogs } = useSeriesActions({
    series,
    use24h,
    shareDetailsByDefault,
    initialEditOpen: autoOpenEdit,
  })
  return (
    <div className="flex items-center gap-1 whitespace-nowrap">
      <Button variant="ghost" size="icon" aria-label={labels.edit} onClick={openEdit}>
        <Pencil className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button variant="ghost" size="icon" aria-label={labels.delete} onClick={openDelete}>
        <Trash2 className="h-3.5 w-3.5" aria-hidden />
      </Button>
      {dialogs}
    </div>
  )
}

function buildSeriesColumns(
  use24h: boolean,
  shareDetailsByDefault: boolean,
): ColumnDef<StandaloneSeriesRow>[] {
  return [
    {
      accessorKey: 'title',
      header: 'Title',
      cell: ({ row }) => (
        <TitleCell
          title={row.original.title}
          color={row.original.color}
          fixed={row.original.fixed}
        />
      ),
    },
    {
      id: 'pattern',
      accessorFn: (row) => formatSeriesLabel(toSeriesLabelInput(row), use24h),
      header: 'Pattern',
      cell: ({ row }) => (
        <span className="whitespace-nowrap">
          {formatSeriesLabel(toSeriesLabelInput(row.original), use24h)}
        </span>
      ),
    },
    {
      id: 'next',
      accessorFn: (row) => row.nextOccurrenceIso ?? undefined,
      header: 'Next occurrence',
      sortUndefined: 'last',
      cell: ({ row }) => (
        <span className="whitespace-nowrap">
          {row.original.nextOccurrenceIso === null
            ? NO_NEXT_EVENT
            : formatDateTime(row.original.nextOccurrenceIso, use24h)}
        </span>
      ),
    },
    {
      id: 'actions',
      header: 'Actions',
      enableSorting: false,
      cell: ({ row }) => (
        <SeriesRowActions
          series={row.original}
          use24h={use24h}
          shareDetailsByDefault={shareDetailsByDefault}
        />
      ),
    },
  ]
}

interface SeriesTableProps {
  readonly items: readonly StandaloneSeriesRow[]
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h?: boolean
  /** Account default (`calendarPrefs.shareDetailsByDefault`) for blocks added in an edit. */
  readonly shareDetailsByDefault?: boolean
}

export function SeriesTable({
  items,
  use24h,
  shareDetailsByDefault,
}: SeriesTableProps): React.JSX.Element {
  const columns = React.useMemo(
    () => buildSeriesColumns(use24h ?? false, shareDetailsByDefault ?? false),
    [use24h, shareDetailsByDefault],
  )
  return <DataTable columns={columns} data={[...items]} />
}
