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
  rule: 'Weekly total: at least 30 km',
  reading: '18 of 30 km this week',
  history: 'Met 5 of the last 6 weeks',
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

  it('leaves out the history line when there is none', () => {
    render(<TargetCard target={{ ...WEEKLY, history: null }} />)
    expect(screen.queryByText(/Met \d+ of/)).not.toBeInTheDocument()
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
