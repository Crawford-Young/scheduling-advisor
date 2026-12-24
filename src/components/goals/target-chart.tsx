'use client'

import * as React from 'react'
import { ChartLine } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import type { TargetStatus } from '@/lib/goals/status'
import { daysBetween } from '@/lib/iso-date'
import {
  STATUS_LABEL,
  type ChartModel,
  type ChartPoint,
  type ChartTimeline,
} from '@/lib/goals/view'
import { Button } from '@/lib/ui'
import { cn } from '@/lib/utils'

// A hand-built SVG chart (cybond-specs#39: no chart dependency). The viewBox
// stretches to the card (preserveAspectRatio none) and every stroke is
// non-scaling, so entry dots are zero-length round-capped lines: they stay
// round at any width. The "Show as table" view carries the same numbers.
// A not-judged bar is hollow and dashed, so it never reads as met by colour alone.
// A milestone's entry chart has a timeline: x is the date, a checkpoint is a
// square at its due date and value, and the target date is a vertical line.
// Every geometry attribute is a plain number (SVG ignores CSS calc()).

const VIEW_WIDTH = 300
const VIEW_HEIGHT = 120
const INSET = 10
/** Headroom above the highest value, as a share of the span. */
const HEADROOM = 0.1
const BAR_FILL = 0.7
const DOT_WIDTH = 8
const LINE_WIDTH = 2
const CHECKPOINT_WIDTH = 10
const TARGET_DATE_DASH = '2 4'
const NOT_JUDGED_DASH = '4 3'

type Result = 'met' | 'missed' | 'in-progress' | 'not-judged'

const RESULT_TEXT: Readonly<Record<Result, string>> = {
  met: 'Met',
  missed: 'Missed',
  'in-progress': 'In progress',
  'not-judged': 'Not judged',
}

const BAR_CLASS: Readonly<Record<Result, string>> = {
  met: 'fill-primary',
  missed: 'fill-destructive',
  'in-progress': 'fill-muted-foreground',
  'not-judged': 'stroke-primary',
}

const PASSING_DOT = 'stroke-primary'
const FAILED_DOT = 'stroke-destructive'

/** An achievement target's dots: red only once the target itself is lost. */
const STATUS_DOT_CLASS: Readonly<Record<TargetStatus, string>> = {
  met: PASSING_DOT,
  maintained: PASSING_DOT,
  on_track: PASSING_DOT,
  no_data: PASSING_DOT,
  upcoming: PASSING_DOT,
  behind: 'stroke-warning-text',
  missed: FAILED_DOT,
  breached: FAILED_DOT,
}

/** The target's status where the chart carries one, else the entry's own pass or breach. */
function dotClass(chart: ChartModel, p: ChartPoint): string {
  if (chart.pointStatus !== undefined) return STATUS_DOT_CLASS[chart.pointStatus]
  return p.passed === false ? FAILED_DOT : PASSING_DOT
}

/** The table's Result text: the same rule as the dot, in the goal page's status wording. */
function resultText(chart: ChartModel, p: ChartPoint): string {
  if (chart.pointStatus !== undefined) return STATUS_LABEL[chart.pointStatus]
  return RESULT_TEXT[resultOf(p)]
}

function resultOf(p: ChartPoint): Result {
  if (p.passed === true) return 'met'
  if (p.passed === false) return 'missed'
  return p.inProgress ? 'in-progress' : 'not-judged'
}

function withUnit(text: string, unit: string): string {
  return unit === '' ? text : `${text} ${unit}`
}

function checkpointText(marker: ChartTimeline['checkpoints'][number]): string {
  return `${marker.label}, ${marker.amount} by ${marker.dateLabel}`
}

function describeChart(label: string, chart: ChartModel): string {
  const count = chart.points.length
  const noun =
    chart.shape === 'bars'
      ? count === 1
        ? 'period'
        : 'periods'
      : count === 1
        ? 'entry'
        : 'entries'
  const { lo, hi } = chart.line
  const target = withUnit(hi === null ? `${lo}` : `${lo} to ${hi}`, chart.unit)
  const dates =
    chart.timeline === undefined
      ? []
      : [
          ...chart.timeline.checkpoints.map((c) => `checkpoint ${checkpointText(c)}`),
          `target date ${chart.timeline.targetDateLabel}`,
        ]
  return [`${label} chart: ${count} ${noun}, target ${target}`, ...dates].join(', ')
}

interface Scale {
  readonly y: (value: number) => number
  /** A point's x: by its date on a timeline, else by its index. */
  readonly x: (index: number, date: string) => number
  readonly slot: number
}

function scaleOf(chart: ChartModel): Scale {
  const { timeline } = chart
  const values = chart.points.map((p) => p.value)
  const marks = [
    chart.line.lo,
    ...(chart.line.hi === null ? [] : [chart.line.hi]),
    ...(timeline?.checkpoints.map((c) => c.value) ?? []),
  ]
  const top = Math.max(...values, ...marks)
  // Bars grow from zero; points zoom to the span they and the target cover.
  const bottom = chart.shape === 'bars' ? 0 : Math.min(...values, ...marks)
  const span = top - bottom || 1
  const hi = top + span * HEADROOM
  const lo = chart.shape === 'bars' ? 0 : bottom - span * HEADROOM
  const usable = VIEW_HEIGHT - 2 * INSET
  const n = chart.points.length
  const width = VIEW_WIDTH - 2 * INSET
  const slot = width / n
  const days = timeline === undefined ? 0 : daysBetween(timeline.start, timeline.end)
  const byDate = (date: string): number =>
    days === 0
      ? VIEW_WIDTH / 2
      : INSET + (daysBetween((timeline as ChartTimeline).start, date) * width) / days
  const byIndex = (index: number): number =>
    chart.shape === 'bars'
      ? INSET + index * slot
      : n === 1
        ? VIEW_WIDTH / 2
        : INSET + (index * width) / (n - 1)
  return {
    y: (value) => INSET + ((hi - value) / (hi - lo)) * usable,
    x: (index, date) => (timeline === undefined ? byIndex(index) : byDate(date)),
    slot,
  }
}

function ChartSvg({ label, chart }: TargetChartProps): React.JSX.Element {
  const scale = scaleOf(chart)
  const { lo, hi } = chart.line
  const stroke = { vectorEffect: 'non-scaling-stroke' } as const
  return (
    <svg
      role="img"
      aria-label={describeChart(label, chart)}
      viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
      preserveAspectRatio="none"
      className="bg-muted/40 h-36 w-full rounded"
    >
      {hi !== null && (
        <rect
          data-target-band="true"
          x={0}
          width={VIEW_WIDTH}
          y={scale.y(hi)}
          height={scale.y(lo) - scale.y(hi)}
          className="fill-success/20"
        />
      )}
      {chart.shape === 'bars'
        ? chart.points.map((p, i) => (
            <rect
              key={p.start}
              data-bar="true"
              data-result={resultOf(p)}
              x={scale.x(i, p.start) + (scale.slot * (1 - BAR_FILL)) / 2}
              width={scale.slot * BAR_FILL}
              y={scale.y(p.value)}
              height={scale.y(0) - scale.y(p.value)}
              className={BAR_CLASS[resultOf(p)]}
              {...(resultOf(p) === 'not-judged'
                ? {
                    ...stroke,
                    fill: 'none',
                    strokeWidth: LINE_WIDTH,
                    strokeDasharray: NOT_JUDGED_DASH,
                  }
                : {})}
            />
          ))
        : chart.points.length > 1 && (
            <polyline
              {...stroke}
              points={chart.points
                .map((p, i) => `${scale.x(i, p.start)},${scale.y(p.value)}`)
                .join(' ')}
              fill="none"
              strokeWidth={LINE_WIDTH}
              className="stroke-primary"
            />
          )}
      {chart.shape === 'points' &&
        chart.points.map((p, i) => (
          <line
            {...stroke}
            key={`${p.start}-${i}`}
            data-point="true"
            x1={scale.x(i, p.start)}
            x2={scale.x(i, p.start)}
            y1={scale.y(p.value)}
            y2={scale.y(p.value)}
            strokeWidth={DOT_WIDTH}
            strokeLinecap="round"
            className={dotClass(chart, p)}
          />
        ))}
      {hi === null && (
        <line
          {...stroke}
          data-target-line="true"
          x1={0}
          x2={VIEW_WIDTH}
          y1={scale.y(lo)}
          y2={scale.y(lo)}
          strokeWidth={LINE_WIDTH}
          strokeDasharray="6 4"
          className="stroke-foreground"
        />
      )}
      {chart.timeline !== undefined && (
        <>
          <line
            {...stroke}
            data-target-date="true"
            x1={scale.x(0, chart.timeline.targetDate)}
            x2={scale.x(0, chart.timeline.targetDate)}
            y1={0}
            y2={VIEW_HEIGHT}
            strokeWidth={LINE_WIDTH}
            strokeDasharray={TARGET_DATE_DASH}
            className="stroke-foreground"
          />
          {chart.timeline.checkpoints.map((c) => (
            <line
              {...stroke}
              key={`${c.date}-${c.label}`}
              data-checkpoint="true"
              x1={scale.x(0, c.date)}
              x2={scale.x(0, c.date)}
              y1={scale.y(c.value)}
              y2={scale.y(c.value)}
              strokeWidth={CHECKPOINT_WIDTH}
              strokeLinecap="square"
              className="stroke-foreground"
            />
          ))}
        </>
      )}
    </svg>
  )
}

/** The chart's dated marks as text: the legend, and the same facts for the table view. */
function KeyDates({ label, timeline }: KeyDatesProps): React.JSX.Element {
  return (
    <ul aria-label={`${label} key dates`} className="text-muted-foreground space-y-1 text-sm">
      {timeline.checkpoints.map((c) => (
        <li key={`${c.date}-${c.label}`} className="flex items-start gap-2">
          <span aria-hidden="true" className="bg-foreground mt-1.5 size-2 shrink-0" />
          <span>{`Checkpoint: ${checkpointText(c)}`}</span>
        </li>
      ))}
      <li className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className="border-foreground mx-[3px] mt-0.5 h-4 w-0 shrink-0 border-l-2 border-dotted"
        />
        <span>{`Target date: ${timeline.targetDateLabel}`}</span>
      </li>
    </ul>
  )
}

interface KeyDatesProps {
  readonly label: string
  readonly timeline: ChartTimeline
}

function ChartTable({ label, chart }: TargetChartProps): React.JSX.Element {
  const judged = chart.points.some((p) => resultOf(p) !== 'not-judged')
  const cell = 'px-2 py-1 text-left'
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm tabular-nums">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="border-b">
            <th scope="col" className={cn(cell, 'font-medium')}>
              {chart.shape === 'bars' ? 'Period starting' : 'Date'}
            </th>
            <th scope="col" className={cn(cell, 'font-medium')}>
              {chart.unit === '' ? 'Value' : `Value (${chart.unit})`}
            </th>
            {judged && (
              <th scope="col" className={cn(cell, 'font-medium')}>
                Result
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {chart.points.map((p, i) => (
            <tr key={`${p.start}-${i}`} className="border-b last:border-0">
              <td className={cn(cell, 'font-mono')}>{p.label}</td>
              <td className={cn(cell, 'font-mono')}>{p.value}</td>
              {judged && <td className={cell}>{resultText(chart, p)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

interface TargetChartProps {
  readonly label: string
  readonly chart: ChartModel
}

/** A target's entries or periods against its line or band, with a table alternative. */
export function TargetChart({ label, chart }: TargetChartProps): React.JSX.Element {
  const [asTable, setAsTable] = React.useState(false)
  if (chart.points.length === 0) {
    return <EmptyPanel icon={ChartLine} title="No entries to chart yet." className="py-6" />
  }
  return (
    <div className="space-y-2">
      {asTable ? (
        <ChartTable label={label} chart={chart} />
      ) : (
        <ChartSvg label={label} chart={chart} />
      )}
      {chart.timeline !== undefined && <KeyDates label={label} timeline={chart.timeline} />}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-pressed={asTable}
        className="aria-pressed:bg-accent aria-pressed:text-accent-foreground"
        onClick={() => setAsTable((v) => !v)}
      >
        Show as table
      </Button>
    </div>
  )
}
