import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import type { ChartModel, ChartPoint } from '@/lib/goals/view'
import { TargetChart } from './target-chart'

function point(value: number, overrides: Partial<ChartPoint> = {}): ChartPoint {
  return {
    start: '2027-02-07',
    label: 'Feb 7, 2027',
    value,
    passed: null,
    inProgress: false,
    ...overrides,
  }
}

const WEEKLY: ChartModel = {
  shape: 'bars',
  unit: 'km',
  line: { lo: 30, hi: null },
  points: [
    point(32, { start: '2027-02-07', label: 'Feb 7, 2027', passed: true }),
    point(12, { start: '2027-01-31', label: 'Jan 31, 2027', passed: false }),
    point(18, { start: '2027-02-14', label: 'Feb 14, 2027', inProgress: true }),
  ],
}

const WEIGHT_RANGE: ChartModel = {
  shape: 'points',
  unit: 'kg',
  line: { lo: 70, hi: 74 },
  points: [
    point(73.8, { label: 'Feb 8, 2027', passed: true }),
    point(74.6, { label: 'Feb 9, 2027', passed: false }),
  ],
}

function yOf(element: Element | null | undefined, attribute: string): number {
  return Number(element?.getAttribute(attribute))
}

describe('TargetChart', () => {
  it('draws one bar per period, marking missed and unfinished periods, under a target line', () => {
    const { container } = render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    const svg = screen.getByRole('img', { name: /Weekly running/ })
    expect(svg).toHaveAccessibleName('Weekly running chart: 3 periods, target 30 km')
    const bars = container.querySelectorAll('[data-bar]')
    expect([...bars].map((b) => b.getAttribute('data-result'))).toEqual([
      'met',
      'missed',
      'in-progress',
    ])
    const line = container.querySelector('[data-target-line]')
    // SVG y grows downward: the 32 km week rises above the 30 km line, the 12 km week stays below.
    expect(yOf(bars[0], 'y')).toBeLessThan(yOf(line, 'y1'))
    expect(yOf(bars[1], 'y')).toBeGreaterThan(yOf(line, 'y1'))
    expect(container.querySelector('[data-target-band]')).toBeNull()
  })

  it('draws entries as connected points inside a target band', () => {
    const { container } = render(<TargetChart label="Healthy weight" chart={WEIGHT_RANGE} />)
    expect(screen.getByRole('img')).toHaveAccessibleName(
      'Healthy weight chart: 2 entries, target 70 to 74 kg',
    )
    const dots = container.querySelectorAll('[data-point]')
    expect(dots).toHaveLength(2)
    expect(container.querySelector('polyline')).not.toBeNull()
    const band = container.querySelector('[data-target-band]')
    const bandTop = yOf(band, 'y')
    const bandBottom = bandTop + yOf(band, 'height')
    // 73.8 sits inside 70-74; 74.6 sits above the band's top edge.
    expect(yOf(dots[0], 'y1')).toBeGreaterThan(bandTop)
    expect(yOf(dots[0], 'y1')).toBeLessThan(bandBottom)
    expect(yOf(dots[1], 'y1')).toBeLessThan(bandTop)
    expect(container.querySelector('[data-target-line]')).toBeNull()
  })

  it('centres a single entry and draws no connecting line', () => {
    const { container } = render(
      <TargetChart
        label="Weight"
        chart={{ ...WEIGHT_RANGE, line: { lo: 77, hi: null }, points: [point(79.4)] }}
      />,
    )
    expect(container.querySelectorAll('[data-point]')).toHaveLength(1)
    expect(container.querySelector('polyline')).toBeNull()
  })

  it('names a single period, and keeps a value sitting on a flat target in view', () => {
    const { container } = render(
      <TargetChart
        label="Pages"
        chart={{ shape: 'points', unit: '', line: { lo: 5, hi: null }, points: [point(5)] }}
      />,
    )
    const dot = yOf(container.querySelector('[data-point]'), 'y1')
    expect(Number.isFinite(dot)).toBe(true)
    expect(dot).toBe(yOf(container.querySelector('[data-target-line]'), 'y1'))
    render(<TargetChart label="Weekly" chart={{ ...WEEKLY, points: [point(3)] }} />)
    expect(screen.getByRole('img', { name: 'Weekly chart: 1 period, target 30 km' })).toBeVisible()
  })

  it('switches to a table with each value and its result, and back', async () => {
    const user = userEvent.setup()
    render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    const table = screen.getByRole('table', { name: 'Weekly running' })
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent)
    expect(headers).toEqual(['Period starting', 'Value (km)', 'Result'])
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map((r) => r.textContent)).toEqual([
      'Feb 7, 202732Met',
      'Jan 31, 202712Missed',
      'Feb 14, 202718In progress',
    ])
    await user.click(screen.getByRole('button', { name: 'Show as chart' }))
    expect(screen.getByRole('img')).toBeInTheDocument()
  })

  it('labels a leading partial week that is over as not judged, never in progress', async () => {
    const user = userEvent.setup()
    // A partial leading week, over and never judged, before an open week.
    const leading = point(9, { start: '2027-01-31', label: 'Jan 31, 2027' })
    const chart = { ...WEEKLY, points: [leading, ...WEEKLY.points.slice(-1)] }
    const { container } = render(<TargetChart label="Weekly running" chart={chart} />)
    const bars = container.querySelectorAll('[data-bar]')
    expect([...bars].map((b) => b.getAttribute('data-result'))).toEqual([
      'not-judged',
      'in-progress',
    ])
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1)
    expect(rows.map((r) => r.textContent)).toEqual([
      'Jan 31, 20279Not judged',
      'Feb 14, 202718In progress',
    ])
  })

  it('tables plain entries by date with no result column when none is judged', async () => {
    const user = userEvent.setup()
    render(
      <TargetChart
        label="Reading"
        chart={{ shape: 'points', unit: '', line: { lo: 5, hi: null }, points: [point(3)] }}
      />,
    )
    expect(screen.getByRole('img')).toHaveAccessibleName('Reading chart: 1 entry, target 5')
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['Date', 'Value'])
  })

  it('says so instead of drawing an empty chart', () => {
    render(<TargetChart label="Weekly running" chart={{ ...WEEKLY, points: [] }} />)
    expect(screen.getByText('No entries to chart yet.')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations as a chart or a table (%s)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
