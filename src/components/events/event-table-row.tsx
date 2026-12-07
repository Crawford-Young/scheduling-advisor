'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Check, Pencil, Trash2 } from 'lucide-react'
import { Badge, Button, Progress, Switch, TableCell, TableRow, toast } from '@/lib/ui'
import {
  useEventActions,
  useSeriesActions,
  type SeriesActionsRow,
} from '@/components/habits/use-row-actions'
import { FixedMark } from '@/components/common/fixed-mark'
import { formatSeriesLabel } from '@/lib/pattern-label'
import { updateEvent } from '@/server/actions/events'
import { updateSeries } from '@/server/actions/series'
import type { EventTableRowData, EventsTableRowData, SeriesTableRowData } from './event-table-rows'

const PERCENT_MAX = 100
const NO_TIME_SET = 'No time set'
const NOT_TRACKED = 'Not tracked'
const SINGLE_WEEK = 1

// A 44px icon target on every row action: the library's icon Button is
// smaller (component-library#250, 44px Button). Delete once it ships.
const ROW_ACTION_CLASS = 'size-11'
const MUTED_LINE_CLASS = 'text-muted-foreground text-xs'

interface DisplayProps {
  /** Display times as 24-hour instead of 12-hour with AM/PM. */
  readonly use24h: boolean
  /** Account default for the Shared flag of blocks added in an edit dialog. */
  readonly shareDetailsByDefault: boolean
}

export interface EventTableRowProps extends DisplayProps {
  readonly row: EventsTableRowData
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

function streakLabel(weeks: number): string {
  if (weeks === 0) return 'No streak yet'
  return weeks === SINGLE_WEEK ? '1-week streak' : `${weeks}-week streak`
}

type ActionResult = { readonly error: unknown } | object

/**
 * The track switch's state: flips at once (optimistic) while the save runs,
 * refreshes the page on success, and on a refusal toasts and falls back to
 * the server value (the optimistic state ends with the transition).
 */
function useTrackToggle(
  title: string,
  tracked: boolean,
  save: (tracked: boolean) => Promise<ActionResult>,
): readonly [boolean, (next: boolean) => void] {
  const router = useRouter()
  const [optimisticTracked, setOptimisticTracked] = React.useOptimistic(tracked)

  function toggle(next: boolean): void {
    React.startTransition(async () => {
      setOptimisticTracked(next)
      const result = await save(next)
      if ('error' in result) {
        toast.error(`Could not update tracking for ${title}`)
        return
      }
      router.refresh()
    })
  }

  return [optimisticTracked, toggle]
}

interface TrackSwitchProps {
  readonly title: string
  readonly checked: boolean
  readonly onCheckedChange: (next: boolean) => void
}

function TrackSwitch({ title, checked, onCheckedChange }: TrackSwitchProps): React.JSX.Element {
  const id = React.useId()
  return (
    // The 20px switch sits in a 44px label, so the whole square is the target.
    <label htmlFor={id} className="inline-flex size-11 cursor-pointer items-center justify-center">
      <span className="sr-only">{`Track ${title}`}</span>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  )
}

interface TitleCellProps {
  readonly title: string
  readonly color: string | null
  readonly suffix?: React.ReactNode
}

function TitleCell({ title, color, suffix }: TitleCellProps): React.JSX.Element {
  return (
    <TableCell className="py-2">
      <div className="flex min-w-40 items-center gap-2">
        <span
          aria-hidden
          className="border-border inline-block size-3 shrink-0 rounded-full border"
          style={color === null ? undefined : { backgroundColor: color }}
        />
        <span className="font-medium">{title}</span>
        {suffix}
      </div>
    </TableCell>
  )
}

interface SeriesProgressProps {
  readonly title: string
  readonly completed: number
  readonly target: number | null
  readonly streak: number
}

function SeriesProgress({
  title,
  completed,
  target,
  streak,
}: SeriesProgressProps): React.JSX.Element {
  return (
    <div className="flex w-32 flex-col gap-1">
      {target === null ? (
        <span className="text-xs tabular-nums">{`${completed} done`}</span>
      ) : (
        <>
          <span className="text-xs tabular-nums">{`${completed} of ${target}`}</span>
          <Progress
            value={fitPercent(completed, target)}
            aria-label={`${title}: ${completed} of ${target} sessions this week`}
          />
        </>
      )}
      <span className={MUTED_LINE_CLASS}>{streakLabel(streak)}</span>
    </div>
  )
}

interface IconActionProps {
  readonly label: string
  readonly onClick: () => void
  readonly disabled?: boolean
  readonly children: React.ReactNode
}

function IconAction({ label, onClick, disabled, children }: IconActionProps): React.JSX.Element {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={ROW_ACTION_CLASS}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  )
}

function SeriesTableRow({
  row,
  use24h,
  shareDetailsByDefault,
}: DisplayProps & { readonly row: SeriesTableRowData }): React.JSX.Element {
  const { series } = row
  const [tracked, toggleTracked] = useTrackToggle(series.title, series.tracked, (next) =>
    updateSeries({ id: series.id, tracked: next }),
  )
  // The dialogs edit what the row shows, so a save mid-toggle keeps the new tracking.
  const shown: SeriesActionsRow = { ...series, tracked }
  const { openEdit, openDelete, dialogs } = useSeriesActions({
    series: shown,
    use24h,
    shareDetailsByDefault,
  })
  const pattern = formatSeriesLabel(
    { ...series, until: series.until === null ? null : new Date(series.until) },
    use24h,
  )

  return (
    <TableRow>
      <TitleCell
        title={series.title}
        color={series.color}
        suffix={series.fixed ? <FixedMark /> : undefined}
      />
      <TableCell className="py-2">Repeating</TableCell>
      <TableCell className="py-2">
        <div className="flex min-w-36 flex-col">
          <span>{pattern}</span>
          {row.nextStartIso !== null && (
            <span className={MUTED_LINE_CLASS}>
              {`Next ${formatDateTime(row.nextStartIso, use24h)}`}
            </span>
          )}
        </div>
      </TableCell>
      <TableCell className="py-2">
        {tracked ? (
          <SeriesProgress
            title={series.title}
            completed={row.completedThisWeek}
            target={series.weeklyTarget}
            streak={row.streak}
          />
        ) : (
          <span className={MUTED_LINE_CLASS}>{NOT_TRACKED}</span>
        )}
      </TableCell>
      <TableCell className="py-0">
        <TrackSwitch title={series.title} checked={tracked} onCheckedChange={toggleTracked} />
      </TableCell>
      <TableCell className="py-0">
        <div className="flex justify-end">
          <IconAction label={`Edit series: ${series.title}`} onClick={openEdit}>
            <Pencil className="h-4 w-4" aria-hidden />
          </IconAction>
          <IconAction label={`Delete series: ${series.title}`} onClick={openDelete}>
            <Trash2 className="h-4 w-4" aria-hidden />
          </IconAction>
          {dialogs}
        </div>
      </TableCell>
    </TableRow>
  )
}

function OneOffTableRow({
  row,
  use24h,
  shareDetailsByDefault,
}: DisplayProps & { readonly row: EventTableRowData }): React.JSX.Element {
  const { event } = row
  const [tracked, toggleTracked] = useTrackToggle(event.title, row.tracked, (next) =>
    updateEvent({ id: event.id, tracked: next }),
  )
  const { completeLabel, isPending, handleComplete, openEdit, openDelete, dialogs } =
    useEventActions({ event, use24h, shareDetailsByDefault })
  const isCompleted = event.status === 'completed'

  return (
    <TableRow>
      <TitleCell
        title={event.title}
        color={event.color}
        suffix={
          <>
            {event.fixed && <FixedMark />}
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
        }
      />
      <TableCell className="py-2">One-off</TableCell>
      <TableCell className="py-2 whitespace-nowrap">
        {event.startAt === null ? NO_TIME_SET : formatDateTime(event.startAt, use24h)}
      </TableCell>
      <TableCell className="py-2">
        {/* A one-off is done once or not at all: no weekly fit, no streak. */}
        {tracked ? (
          <span className="text-xs">{isCompleted ? 'Done' : 'Not done'}</span>
        ) : (
          <span className={MUTED_LINE_CLASS}>{NOT_TRACKED}</span>
        )}
      </TableCell>
      <TableCell className="py-0">
        <TrackSwitch title={event.title} checked={tracked} onCheckedChange={toggleTracked} />
      </TableCell>
      <TableCell className="py-0">
        <div className="flex justify-end">
          <IconAction
            label={`${completeLabel}: ${event.title}`}
            onClick={handleComplete}
            disabled={isPending}
          >
            <Check className="h-4 w-4" aria-hidden />
          </IconAction>
          <IconAction label={`Edit event: ${event.title}`} onClick={openEdit}>
            <Pencil className="h-4 w-4" aria-hidden />
          </IconAction>
          <IconAction label={`Delete event: ${event.title}`} onClick={openDelete}>
            <Trash2 className="h-4 w-4" aria-hidden />
          </IconAction>
          {dialogs}
        </div>
      </TableCell>
    </TableRow>
  )
}

/** One row of the Events table: a series or a one-off, with its track switch and actions. */
export function EventTableRow({ row, ...display }: EventTableRowProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesTableRow row={row} {...display} />
  ) : (
    <OneOffTableRow row={row} {...display} />
  )
}
