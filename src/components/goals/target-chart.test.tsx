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

  describe("an achievement target's entry dots follow the target's status", () => {
    // Every entry short of the target reads `passed: false`; that is not a miss.
    const losing = (pointStatus: ChartModel['pointStatus']): ChartModel => ({
      shape: 'points',
      unit: 'kg',
      line: { lo: 78, hi: null },
      points: [
        point(81.6, { start: '2027-02-01', label: 'Feb 1, 2027', passed: false }),
        point(80.3, { start: '2027-02-09', label: 'Feb 9, 2027', passed: false }),
      ],
      pointStatus,
    })
    const dotClasses = (chart: ChartModel): string[] => {
      const { container } = render(<TargetChart label="Reach 78 kg" chart={chart} />)
      return [...container.querySelectorAll('[data-point]')].map(
        (dot) => dot.getAttribute('class') ?? '',
      )
    }

    it.each(['on_track', 'met', 'upcoming', 'no_data'] as const)(
      'is not red while the target is %s',
      (status) => {
        expect(dotClasses(losing(status))).toEqual(['stroke-primary', 'stroke-primary'])
      },
    )

    it('takes the warning tone when the target is behind', () => {
      expect(dotClasses(losing('behind'))).toEqual(['stroke-warning-text', 'stroke-warning-text'])
    })

    it('is red only once the target is missed', () => {
      expect(dotClasses(losing('missed'))).toEqual(['stroke-destructive', 'stroke-destructive'])
    })

    it("keeps each entry's own pass or breach on a maintain target", () => {
      expect(dotClasses(WEIGHT_RANGE)).toEqual(['stroke-primary', 'stroke-destructive'])
    })

    // The table is the chart's text alternative: its Result column says what
    // the dots show, in the status wording the goal page already uses.
    const tableResults = async (chart: ChartModel): Promise<(string | null)[]> => {
      const user = userEvent.setup()
      render(<TargetChart label="Reach 78 kg" chart={chart} />)
      await user.click(screen.getByRole('button', { name: 'Show as table' }))
      return within(screen.getByRole('table'))
        .getAllByRole('row')
        .slice(1)
        .map((row) => within(row).getAllByRole('cell').at(-1)?.textContent ?? null)
    }

    it.each([
      ['on_track', 'On track'],
      ['behind', 'Behind'],
      ['missed', 'Missed'],
      ['met', 'Met'],
    ] as const)('the table reads the target status while it is %s', async (status, text) => {
      expect(await tableResults(losing(status))).toEqual([text, text])
    })

    it("the table keeps each entry's own result on a maintain target", async () => {
      expect(await tableResults(WEIGHT_RANGE)).toEqual(['Met', 'Missed'])
    })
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
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    expect(screen.getByRole('img')).toBeInTheDocument()
  })

  it('is a toggle button whose pressed state says the table is showing', async () => {
    const user = userEvent.setup()
    render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    const toggle = screen.getByRole('button', { name: 'Show as table' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await user.click(toggle)
    expect(screen.getByRole('button', { name: 'Show as table' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('looks pressed while the table shows, not only to a screen reader', () => {
    render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    const toggle = screen.getByRole('button', { name: 'Show as table' })
    expect(toggle.className).toContain('aria-pressed:bg-accent')
    expect(toggle.className).toContain('aria-pressed:text-accent-foreground')
  })

  it('draws a not-judged bar hollow and dashed, so it is not told from a met bar by colour alone', () => {
    const leading = point(9, { start: '2027-01-31', label: 'Jan 31, 2027' })
    const chart = { ...WEEKLY, points: [leading, WEEKLY.points[0]!] }
    const { container } = render(<TargetChart label="Weekly running" chart={chart} />)
    const [notJudged, met] = container.querySelectorAll('[data-bar]')
    expect(notJudged).toHaveAttribute('data-result', 'not-judged')
    expect(notJudged).toHaveAttribute('fill', 'none')
    expect(notJudged).toHaveAttribute('stroke-dasharray')
    expect(notJudged).toHaveAttribute('vector-effect', 'non-scaling-stroke')
    expect(met).toHaveAttribute('data-result', 'met')
    expect(met).not.toHaveAttribute('fill')
    expect(met).not.toHaveAttribute('stroke-dasharray')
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

  it('sets the table date and value cells in the mono face, not the result', async () => {
    const user = userEvent.setup()
    render(<TargetChart label="Weekly running" chart={WEEKLY} />)
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    const [date, value, result] = within(screen.getAllByRole('row')[1]!).getAllByRole('cell')
    expect(date).toHaveClass('font-mono')
    expect(value).toHaveClass('font-mono')
    expect(result).not.toHaveClass('font-mono')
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

// A milestone's entry-window chart: x is time, from the goal's start to its target date.
const LONG_RUN: ChartModel = {
  shape: 'points',
  unit: 'km',
  line: { lo: 32, hi: null },
  points: [
    point(6, { start: '2027-01-03', label: 'Jan 3, 2027' }),
    point(24, { start: '2027-02-22', label: 'Feb 22, 2027' }),
  ],
  timeline: {
    start: '2027-01-03',
    end: '2027-04-13',
    targetDate: '2027-04-13',
    targetDateLabel: 'Apr 13, 2027',
    checkpoints: [
      {
        date: '2027-01-23',
        dateLabel: 'Jan 23, 2027',
        label: 'A 10 km run',
        value: 10,
        amount: '10 km',
      },
    ],
  },
}
const GEOMETRY = ['x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height', 'points']

describe('TargetChart: a milestone timeline', () => {
  it('places entries, checkpoints and the target date by their dates', () => {
    const { container } = render(<TargetChart label="Longest run" chart={LONG_RUN} />)
    const dots = container.querySelectorAll('[data-point]')
    const marker = container.querySelector('[data-checkpoint]')
    const dateLine = container.querySelector('[data-target-date]')
    // 100 days span 280 units from x = 10: day 0, day 20, day 50 and day 100.
    expect(yOf(dots[0], 'x1')).toBe(10)
    expect(yOf(marker, 'x1')).toBe(66)
    expect(yOf(dots[1], 'x1')).toBe(150)
    expect(yOf(dateLine, 'x1')).toBe(290)
    expect(yOf(dateLine, 'x2')).toBe(290)
    // The target-date line is vertical and spans the plot.
    expect(yOf(dateLine, 'y1')).toBe(0)
    expect(yOf(dateLine, 'y2')).toBe(120)
    // The checkpoint sits at its own value: above the 6 km run, below the 24 km one.
    expect(yOf(marker, 'y1')).toBeLessThan(yOf(dots[0], 'y1'))
    expect(yOf(marker, 'y1')).toBeGreaterThan(yOf(dots[1], 'y1'))
  })

  it('names the checkpoints and the target date for a screen reader and as visible text', async () => {
    const user = userEvent.setup()
    render(<TargetChart label="Longest run" chart={LONG_RUN} />)
    expect(screen.getByRole('img')).toHaveAccessibleName(
      'Longest run chart: 2 entries, target 32 km, checkpoint A 10 km run, 10 km by Jan 23, 2027, target date Apr 13, 2027',
    )
    const items = (): (string | null)[] =>
      within(screen.getByRole('list', { name: 'Longest run key dates' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent)
    const expected = ['Checkpoint: A 10 km run, 10 km by Jan 23, 2027', 'Target date: Apr 13, 2027']
    expect(items()).toEqual(expected)
    // The table view keeps the same key dates.
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    expect(items()).toEqual(expected)
  })

  it('centres everything when the timeline is a single day', () => {
    const chart: ChartModel = {
      ...LONG_RUN,
      points: [point(6, { start: '2027-01-03' })],
      timeline: {
        ...LONG_RUN.timeline!,
        end: '2027-01-03',
        targetDate: '2027-01-03',
        checkpoints: [],
      },
    }
    const { container } = render(<TargetChart label="Longest run" chart={chart} />)
    expect(yOf(container.querySelector('[data-point]'), 'x1')).toBe(150)
    expect(yOf(container.querySelector('[data-target-date]'), 'x1')).toBe(150)
  })

  it('keeps a chart without a timeline spaced by entry, with no key dates', () => {
    const { container } = render(<TargetChart label="Weight" chart={WEIGHT_RANGE} />)
    expect(container.querySelector('[data-target-date]')).toBeNull()
    expect(container.querySelector('[data-checkpoint]')).toBeNull()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('uses only numeric or % SVG geometry (no CSS calc)', () => {
    const { container } = render(<TargetChart label="Longest run" chart={LONG_RUN} />)
    for (const node of container.querySelectorAll('svg *')) {
      for (const name of GEOMETRY) {
        const value = node.getAttribute(name)
        if (value !== null) expect(value).toMatch(/^[-\d.,\s%]+$/)
      }
    }
  })

  it.each(['dark', 'light'])('has no axe violations with a timeline (%s)', async (theme) => {
    document.documentElement.className = theme
    const user = userEvent.setup()
    const { container } = render(<TargetChart label="Longest run" chart={LONG_RUN} />)
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'Show as table' }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
