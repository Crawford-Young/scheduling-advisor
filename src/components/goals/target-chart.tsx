'use client'

import * as React from 'react'
import type { ChartModel, ChartPoint } from '@/lib/goals/view'
import { Button } from '@/lib/ui'
import { cn } from '@/lib/utils'

// A hand-built SVG chart (cybond-specs#39: no chart dependency). The viewBox
// stretches to the card (preserveAspectRatio none) and every stroke is
// non-scaling, so entry dots are zero-length round-capped lines: they stay
// round at any width. The "Show as table" view carries the same numbers.

const VIEW_WIDTH = 300
const VIEW_HEIGHT = 120
const INSET = 10
/** Headroom above the highest value, as a share of the span. */
const HEADROOM = 0.1
const BAR_FILL = 0.7
const DOT_WIDTH = 8
const LINE_WIDTH = 2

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
  'not-judged': 'fill-primary',
}

function resultOf(p: ChartPoint): Result {
  if (p.passed === true) return 'met'
  if (p.passed === false) return 'missed'
  return p.inProgress ? 'in-progress' : 'not-judged'
}

function withUnit(text: string, unit: string): string {
  return unit === '' ? text : `${text} ${unit}`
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
  return `${label} chart: ${count} ${noun}, target ${target}`
}

interface Scale {
  readonly y: (value: number) => number
  readonly x: (index: number) => number
  readonly slot: number
}

function scaleOf(chart: ChartModel): Scale {
  const values = chart.points.map((p) => p.value)
  const marks = [chart.line.lo, ...(chart.line.hi === null ? [] : [chart.line.hi])]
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
  return {
    y: (value) => INSET + ((hi - value) / (hi - lo)) * usable,
    x: (index) =>
      chart.shape === 'bars'
        ? INSET + index * slot
        : n === 1
          ? VIEW_WIDTH / 2
          : INSET + (index * width) / (n - 1),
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
              x={scale.x(i) + (scale.slot * (1 - BAR_FILL)) / 2}
              width={scale.slot * BAR_FILL}
              y={scale.y(p.value)}
              height={scale.y(0) - scale.y(p.value)}
              className={BAR_CLASS[resultOf(p)]}
            />
          ))
        : chart.points.length > 1 && (
            <polyline
              {...stroke}
              points={chart.points.map((p, i) => `${scale.x(i)},${scale.y(p.value)}`).join(' ')}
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
            x1={scale.x(i)}
            x2={scale.x(i)}
            y1={scale.y(p.value)}
            y2={scale.y(p.value)}
            strokeWidth={DOT_WIDTH}
            strokeLinecap="round"
            className={p.passed === false ? 'stroke-destructive' : 'stroke-primary'}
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
    </svg>
  )
}

function ChartTable({ label, chart }: TargetChartProps): React.JSX.Element {
  const judged = chart.points.some((p) => resultOf(p) !== 'not-judged')
  const cell = 'px-2 py-1 text-left'
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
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
              <td className={cell}>{p.label}</td>
              <td className={cell}>{p.value}</td>
              {judged && <td className={cell}>{RESULT_TEXT[resultOf(p)]}</td>}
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
    return <p className="text-muted-foreground text-sm">No entries to chart yet.</p>
  }
  return (
    <div className="space-y-2">
      {asTable ? (
        <ChartTable label={label} chart={chart} />
      ) : (
        <ChartSvg label={label} chart={chart} />
      )}
      <Button type="button" variant="ghost" size="sm" onClick={() => setAsTable((v) => !v)}>
        {asTable ? 'Show as chart' : 'Show as table'}
      </Button>
    </div>
  )
}
