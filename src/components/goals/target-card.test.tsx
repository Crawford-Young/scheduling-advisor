import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import type { TargetView } from '@/lib/goals/view'
import { TargetCard } from './target-card'

const WEEKLY: TargetView = {
  id: 't1',
  label: 'Weekly running',
  measureId: 'm1',
  measureName: 'Distance',
  status: 'on_track',
  progressPercent: 60,
  progressLabel: '60% there',
  nearCap: false,
  rule: 'Weekly total: at least 30 km',
  reading: '18 of 30 km this week',
  history: 'Met 5 of the last 6 weeks',
  hint: null,
  chart: {
    shape: 'bars',
    unit: 'km',
    line: { lo: 30, hi: null },
    points: [
      { start: '2027-02-07', label: 'Feb 7, 2027', value: 32, passed: true, inProgress: false },
    ],
  },
}

describe('TargetCard', () => {
  it('shows the target, its status, rule, reading, history and chart', () => {
    render(<TargetCard target={WEEKLY} />)
    const card = screen.getByRole('article', { name: 'Weekly running' })
    const c = within(card)
    expect(c.getByRole('heading', { level: 2, name: 'Weekly running' })).toBeInTheDocument()
    expect(c.getByText('On track')).toBeInTheDocument()
    expect(c.getByText('60% there')).toBeInTheDocument()
    const bar = c.getByRole('progressbar', { name: 'Weekly running progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '60')
    expect(bar).toHaveAttribute('aria-valuetext', '60% there')
    expect(c.getByText('Weekly total: at least 30 km')).toBeInTheDocument()
    expect(c.getByText('18 of 30 km this week')).toBeInTheDocument()
    expect(c.getByText('Met 5 of the last 6 weeks')).toBeInTheDocument()
    expect(c.getByRole('img', { name: /Weekly running chart/ })).toBeInTheDocument()
  })

  const NEAR_CAP: TargetView = {
    ...WEEKLY,
    status: 'on_track',
    progressPercent: 90,
    progressLabel: '90% used',
    nearCap: true,
    reading: 'Now 90 km, limit 100 km; pace allows 24.46 km by today',
  }

  it('shows a running limit by the share used, beside its status (#238)', () => {
    render(<TargetCard target={NEAR_CAP} />)
    const card = within(screen.getByRole('article', { name: 'Weekly running' }))
    expect(card.getByText('On track')).toBeInTheDocument()
    expect(card.getByText('90% used')).toBeInTheDocument()
    expect(card.queryByText(/% there/)).not.toBeInTheDocument()
    const bar = card.getByRole('progressbar', { name: 'Weekly running progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '90')
    // A screen reader hears the share used, not a bare "90%" read as progress.
    expect(bar).toHaveAttribute('aria-valuetext', '90% used')
    expect(
      card.getByText('Now 90 km, limit 100 km; pace allows 24.46 km by today'),
    ).toBeInTheDocument()
  })

  it('fills the bar in the warning tone near the cap, and the primary tone otherwise (#238)', () => {
    const { unmount } = render(<TargetCard target={NEAR_CAP} />)
    const fill = (): Element | null => screen.getByRole('progressbar').firstElementChild
    expect(fill()).toHaveClass('bg-warning-text')
    expect(fill()).not.toHaveClass('bg-primary')
    unmount()
    render(<TargetCard target={WEEKLY} />)
    expect(fill()).toHaveClass('bg-primary')
    expect(fill()).not.toHaveClass('bg-warning-text')
  })

  it('leaves out the history line and the hint when there are none', () => {
    render(<TargetCard target={{ ...WEEKLY, history: null }} />)
    expect(screen.queryByText(/Met \d+ of/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Log 0/)).not.toBeInTheDocument()
  })

  it('shows the no-data hint for an unlogged period', () => {
    render(
      <TargetCard
        target={{
          ...WEEKLY,
          hint: 'Log 0 dated between Jan 10, 2027 and Jan 16, 2027 to count that week',
        }}
      />,
    )
    const card = within(screen.getByRole('article', { name: 'Weekly running' }))
    expect(
      card.getByText('Log 0 dated between Jan 10, 2027 and Jan 16, 2027 to count that week'),
    ).toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(
      <main>
        <TargetCard target={WEEKLY} />
        <TargetCard target={{ ...NEAR_CAP, id: 't2', label: 'Spend cap' }} />
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('TargetCard: one long unbroken word', () => {
  it('breaks the target label anywhere', () => {
    const label = 'w'.repeat(80)
    render(<TargetCard target={{ ...WEEKLY, label }} />)
    expect(screen.getByRole('heading', { level: 2 })).toHaveClass('wrap-anywhere')
  })
})
