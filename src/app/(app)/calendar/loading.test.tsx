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
  // One 44px row: the sleep toggle 16px from the 44px Add button, 220px wide
  // (measured at 1280px). Below md both live in the view header (cybond-specs#18).
  it('keeps the one-row toolbar 16px over the grid from md, as the page does (mb-4)', () => {
    const { container } = render(<CalendarLoading />)
    const toolbar = container.querySelector('.h-11.justify-end')
    expect(toolbar).toHaveClass('mb-4', 'max-md:hidden')
    expect(toolbar?.firstElementChild).toHaveClass('h-11', 'w-55')
  })

  it("holds the view header's place above a nav-less grid, as CalendarClient does before hydration", () => {
    render(<CalendarLoading />)
    const header = screen.getByTestId('calendar-header-skeleton')
    expect(header).toHaveClass('mb-4', 'h-11')
    expect(header.nextElementSibling).toBe(screen.getByTestId('week-calendar-skeleton'))
    expect(screen.queryByTestId('week-calendar-skeleton-nav')).not.toBeInTheDocument()
  })

  // cybond-specs#25: the same height chain as the page and CalendarNavigator,
  // so the toolbar and header sit where they will when the page streams in.
  it('fills the height as the page does, with the navigator-shaped skeleton growing', () => {
    render(<CalendarLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild
    expect(page).toHaveClass('flex', 'min-h-full', 'min-w-0', 'flex-col')
    // cybond-specs#760: no width cap, the grid takes all the room beside the mini month.
    expect(page).not.toHaveClass('max-w-5xl')
    expect(page).not.toHaveClass('mx-auto')
    const column = screen.getByTestId('calendar-header-skeleton').parentElement!
    expect(column).toHaveClass('@container', 'flex', 'grow', 'flex-col')
    expect(column.parentElement).toHaveClass('flex', 'grow', 'flex-col', 'xl:grid')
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
