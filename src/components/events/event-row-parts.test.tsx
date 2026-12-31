import { render, act, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { eventColorVariants } from '@/lib/ui'
import {
  ColorDot,
  OneOffActions,
  SeriesActions,
  SeriesPatternLine,
  type OneOffEntry,
  type SeriesEntry,
} from './event-row-parts'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/server/actions/series-added', () => ({ countAddedEvents: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn() }))

// The fill is the variant's own `bg-*` class (cn drops the chip's padding and
// type size, which the dot overrides).
function fillOf(color: 'amber' | 'default'): string {
  return (
    eventColorVariants({ color })
      .split(' ')
      .find((c) => c.startsWith('bg-')) ?? ''
  )
}

function dotOf(color: string | null): HTMLElement {
  const { container } = render(<ColorDot color={color} />)
  return container.firstElementChild as HTMLElement
}

describe('ColorDot', () => {
  it('paints a library colour that is not a CSS colour through the chip classes', () => {
    const dot = dotOf('amber')
    expect(fillOf('amber')).toBe('bg-event-amber')
    expect(dot).toHaveClass('bg-event-amber')
    expect(dot.style.backgroundColor).toBe('')
  })

  it('paints null and unknown names as the default colour', () => {
    for (const color of [null, 'not-a-colour']) {
      const dot = dotOf(color)
      expect(dot).toHaveClass(fillOf('default'))
    }
  })

  it('stays a decorative 12px circle', () => {
    const dot = dotOf('amber')
    expect(dot).toHaveAttribute('aria-hidden', 'true')
    expect(dot).toHaveClass('size-3', 'shrink-0', 'rounded-full')
  })
})

const ENTRY_BASE = {
  openEdit: vi.fn(),
  openDelete: vi.fn(),
  dialogs: null,
  isPending: false,
  tracked: true,
  toggleTracked: vi.fn(),
}
const SERIES_ENTRY: SeriesEntry = {
  ...ENTRY_BASE,
  isCheckingDelete: false,
  pattern: 'Every weekday',
  times: ['9:00 AM'],
  zoneNote: null,
  notes: [],
}
const ONE_OFF_ENTRY: OneOffEntry = {
  id: 'e1',
  ...ENTRY_BASE,
  when: 'No time set',
  shortWhen: 'No time set',
  isCompleted: false,
  completeLabel: 'Mark complete',
  handleComplete: vi.fn(),
  addToSeries: null,
}

function expectTooltip(name: string, text: string): void {
  const button = screen.getByRole('button', { name })
  act(() => button.focus())
  expect(screen.getByRole('tooltip').textContent).toBe(text)
  act(() => button.blur())
}

describe('row action tooltips', () => {
  it('shortens the series actions to Edit and Delete', () => {
    render(<SeriesActions title="Run" entry={SERIES_ENTRY} />)
    expectTooltip('Edit series: Run', 'Edit')
    expectTooltip('Delete series: Run', 'Delete')
  })

  it('marks Delete busy, not disabled, while it checks the series', () => {
    render(<SeriesActions title="Run" entry={{ ...SERIES_ENTRY, isCheckingDelete: true }} />)
    const button = screen.getByRole('button', { name: 'Delete series: Run' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toBeEnabled()
  })

  it('shortens the one-off actions to their verbs', () => {
    render(<OneOffActions title="Dentist" entry={ONE_OFF_ENTRY} />)
    expectTooltip('Mark complete: Dentist', 'Mark complete')
    expectTooltip('Edit event: Dentist', 'Edit')
    expectTooltip('Delete event: Dentist', 'Delete')
    expect(screen.queryByRole('button', { name: 'Add to series: Dentist' })).toBeNull()
  })

  it('puts Add to series first on a one-off that can be added', () => {
    const addToSeries = vi.fn()
    render(<OneOffActions title="Dentist" entry={{ ...ONE_OFF_ENTRY, addToSeries }} />)
    expect(screen.getAllByRole('button')[0]).toHaveAccessibleName('Add to series: Dentist')
    expectTooltip('Add to series: Dentist', 'Add to series')
    screen.getByRole('button', { name: 'Add to series: Dentist' }).click()
    expect(addToSeries).toHaveBeenCalledOnce()
  })
})

describe('SeriesPatternLine', () => {
  it('shows a focus ring on its pattern button', () => {
    render(<SeriesPatternLine title="Run" entry={SERIES_ENTRY} />)
    const button = screen.getByRole('button', { name: 'Every weekday: Run' })
    expect(button).toHaveClass(
      'focus-visible:ring-ring',
      'focus-visible:ring-2',
      'focus-visible:outline-none',
    )
    expect(button.className).toMatch(/(^| )rounded/)
  })
})
