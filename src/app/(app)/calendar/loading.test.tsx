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
// No prefs: the page's 07:00–23:00 default window (cybond-specs#15), i.e. 16 rows.
const DEFAULT_HOUR_COUNT = 16

describe('CalendarLoading', () => {
  // #803: the header row holds every control, so no toolbar row sits above it.
  it('draws no toolbar row: the view header is the first row', () => {
    render(<CalendarLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild!
    expect(page.children).toHaveLength(1)
    expect(page.firstElementChild).toContainElement(screen.getByTestId('calendar-header-skeleton'))
    expect(page.querySelector('.justify-end')).toBeNull()
  })

  it("holds the view header's place above a nav-less grid, as CalendarClient does before hydration", () => {
    render(<CalendarLoading />)
    const header = screen.getByTestId('calendar-header-skeleton')
    expect(header).toHaveClass('mb-4', 'h-11')
    expect(header.nextElementSibling).toBe(screen.getByTestId('week-calendar-skeleton'))
    expect(screen.queryByTestId('week-calendar-skeleton-nav')).not.toBeInTheDocument()
  })

  // cybond-specs#25: the same height chain as the page and CalendarNavigator,
  // so the header sits where they will when the page streams in.
  it('fills the height as the page does, with the navigator-shaped skeleton growing', () => {
    render(<CalendarLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild
    expect(page).toHaveClass('flex', 'min-h-full', 'flex-col')
    // #760: no width cap, the grid takes all the room.
    expect(page).not.toHaveClass('max-w-5xl')
    expect(page).not.toHaveClass('mx-auto')
    const column = screen.getByTestId('calendar-header-skeleton').parentElement!
    expect(column).toHaveClass('@container', 'flex', 'grow', 'flex-col')
    expect(column.parentElement).toHaveClass('flex', 'grow', 'flex-col')
    // cybond-specs#47: no sidebar mini-month column to hold room for.
    expect(column.parentElement).not.toHaveClass('xl:grid')
    expect(column.parentElement!.children).toHaveLength(1)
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
