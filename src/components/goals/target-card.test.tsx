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
    expect(c.getByRole('progressbar', { name: 'Weekly running progress' })).toHaveAttribute(
      'aria-valuenow',
      '60',
    )
    expect(c.getByText('Weekly total: at least 30 km')).toBeInTheDocument()
    expect(c.getByText('18 of 30 km this week')).toBeInTheDocument()
    expect(c.getByText('Met 5 of the last 6 weeks')).toBeInTheDocument()
    expect(c.getByRole('img', { name: /Weekly running chart/ })).toBeInTheDocument()
  })

  it('shows a running limit as under its limit, not as "100% there", beside its status (#238)', () => {
    render(
      <TargetCard
        target={{
          ...WEEKLY,
          status: 'behind',
          progressPercent: 100,
          progressLabel: 'Under the limit',
          reading: 'Now 90 km, limit 100 km; pace allows 24.46 km by today',
        }}
      />,
    )
    const card = within(screen.getByRole('article', { name: 'Weekly running' }))
    expect(card.getByText('Behind')).toBeInTheDocument()
    expect(card.getByText('Under the limit')).toBeInTheDocument()
    expect(card.queryByText('100% there')).not.toBeInTheDocument()
    expect(
      card.getByText('Now 90 km, limit 100 km; pace allows 24.46 km by today'),
    ).toBeInTheDocument()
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
      </main>,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
