import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import type { GoalView, TargetView } from '@/lib/goals/view'
import { GoalList } from './goal-list'
import { GoalStatusLine, ProgressBar } from './goal-progress'

const TARGET: TargetView = {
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
  history: null,
  hint: null,
  chart: { shape: 'bars', unit: 'km', line: { lo: 30, hi: null }, points: [] },
}

const GOALS: GoalView[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Run more',
    archived: false,
    kind: 'ongoing',
    targetDate: null,
    doneEvent: null,
    status: 'on_track',
    statusLabel: 'On track',
    targetDateLine: null,
    progressPercent: 60,
    targets: [TARGET],
    habits: ['Run'],
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Sleep well',
    archived: false,
    kind: 'ongoing',
    targetDate: null,
    doneEvent: null,
    status: 'breached',
    statusLabel: 'Breached',
    targetDateLine: null,
    progressPercent: 30,
    targets: [],
    habits: [],
  },
]

const LIMITS_ONLY: GoalView = {
  ...GOALS[0]!,
  id: '33333333-3333-4333-8333-333333333333',
  title: 'Spend less',
  progressPercent: null,
  targets: [],
  habits: [],
}

describe('ProgressBar', () => {
  it('exposes its value to assistive tech and fills to it', () => {
    render(<ProgressBar percent={60} label="Run more progress" />)
    const bar = screen.getByRole('progressbar', { name: 'Run more progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '60')
    expect(bar.firstElementChild).toHaveStyle({ width: '60%' })
  })
})

describe('GoalStatusLine', () => {
  it('names the status in its tone and the percent there', () => {
    render(<GoalStatusLine status="behind" percent={40} />)
    expect(screen.getByText('Behind')).toHaveClass('text-warning-text')
    expect(screen.getByText('40% there')).toBeInTheDocument()
  })

  it('reads the status word alone when there is no percent (#238)', () => {
    const { container } = render(<GoalStatusLine status="on_track" percent={null} />)
    expect(container.querySelector('p')?.textContent).toBe('On track')
  })
})

describe('GoalList', () => {
  it('links each goal to its page with its status, progress and target readings', () => {
    render(<GoalList goals={GOALS} />)
    const items = screen.getAllByRole('listitem').filter((li) => li.parentElement?.dataset.goals)
    expect(items).toHaveLength(2)
    const first = within(items[0] as HTMLElement)
    expect(first.getByRole('link', { name: 'Run more' })).toHaveAttribute(
      'href',
      '/goals/11111111-1111-4111-8111-111111111111',
    )
    expect(first.getByText('On track')).toHaveClass('text-success-text')
    expect(first.getByText('Weekly running: 18 of 30 km this week')).toBeInTheDocument()
    expect(first.getByRole('progressbar', { name: 'Run more progress' })).toBeInTheDocument()
    expect(within(items[1] as HTMLElement).getByText('Breached')).toBeInTheDocument()
  })

  it('names the linked habits in a muted line, and none for a goal with no habits', () => {
    render(<GoalList goals={GOALS} />)
    const items = screen.getAllByRole('listitem').filter((li) => li.parentElement?.dataset.goals)
    expect(within(items[0] as HTMLElement).getByText('Habits: Run')).toHaveClass(
      'text-muted-foreground',
    )
    expect(items[1]).not.toHaveTextContent('Habits:')
  })

  it('shows no percent and no bar for a goal of limits only (#238)', () => {
    render(<GoalList goals={[LIMITS_ONLY]} />)
    const item = screen.getAllByRole('listitem')[0] as HTMLElement
    expect(within(item).getByText('On track')).toBeInTheDocument()
    expect(item).not.toHaveTextContent('%')
    expect(within(item).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(<GoalList goals={[...GOALS, LIMITS_ONLY]} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('GoalList: a milestone', () => {
  it('shows the goal’s own headline word, "Achieved", for a met milestone', () => {
    render(
      <GoalList
        goals={[{ ...GOALS[0]!, kind: 'milestone', status: 'met', statusLabel: 'Achieved' }]}
      />,
    )
    expect(screen.getByText('Achieved')).toBeInTheDocument()
    expect(screen.queryByText('Met')).not.toBeInTheDocument()
  })
})

describe('GoalList: one long unbroken word', () => {
  const word = 'w'.repeat(120)

  it('may break a title, a target line and the habit names anywhere', () => {
    render(
      <GoalList
        goals={[
          { ...GOALS[0]!, title: word, habits: [word], targets: [{ ...TARGET, label: word }] },
        ]}
      />,
    )
    expect(screen.getByRole('heading', { level: 2 })).toHaveClass('wrap-anywhere')
    expect(screen.getByText(`Habits: ${word}`)).toHaveClass('wrap-anywhere')
    expect(screen.getByText(`${word}: ${TARGET.reading}`)).toHaveClass('wrap-anywhere')
  })
})
