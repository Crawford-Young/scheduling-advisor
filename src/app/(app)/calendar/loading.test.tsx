import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import CalendarLoading from './loading'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      exit,
    }: {
      readonly children: React.ReactNode
      readonly exit?: string
    }) => (
      <div data-testid="view-transition" data-exit={exit}>
        {children}
      </div>
    ),
  }
})

const HOUR_HEIGHT_PX = 56
// No prefs: the page's 09:00–17:00 default window, i.e. 8 rows.
const DEFAULT_HOUR_COUNT = 8

describe('CalendarLoading', () => {
  it('keeps the toolbar 16px over the grid, as the page does (mb-4)', () => {
    const { container } = render(<CalendarLoading />)
    expect(container.querySelector('.h-10.justify-end')).toHaveClass('mb-4')
  })

  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<CalendarLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('draws the same week skeleton the calendar renders before hydration, at the default hours', () => {
    render(<CalendarLoading />)
    expect(screen.getByTestId('week-calendar-skeleton')).toBeInTheDocument()
    expect(screen.getByTestId('week-calendar-skeleton-grid')).toHaveStyle({
      height: `${DEFAULT_HOUR_COUNT * HOUR_HEIGHT_PX}px`,
    })
  })
})
