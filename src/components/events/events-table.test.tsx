import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'
import { eventTableRow, seriesTableRow } from '../../../tests/mocks/events-table-fixtures'
import { EventsTable, type EventsTableProps } from './events-table'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))

function props(
  patch: Partial<EventsTableProps> = {},
  view: Partial<EventsView> = {},
): EventsTableProps {
  return {
    rows: [seriesTableRow(), eventTableRow()],
    view: { ...DEFAULT_EVENTS_VIEW, ...view },
    total: 2,
    page: 1,
    pageCount: 1,
    use24h: false,
    shareDetailsByDefault: false,
    ...patch,
  }
}

function header(name: string): HTMLElement {
  return screen.getByRole('columnheader', { name })
}

describe('EventsTable', () => {
  it('is a real table with a caption naming the count, sort and page', () => {
    render(<EventsTable {...props({ total: 45, page: 2, pageCount: 3 })} />)
    const table = screen.getByRole('table', {
      name: 'Your events: 45, sorted by title, A to Z. Page 2 of 3.',
    })
    // One header row plus one row per entry.
    expect(within(table).getAllByRole('row')).toHaveLength(3)
  })

  it('names the date sort and its direction', () => {
    render(<EventsTable {...props({ total: 1 }, { sort: 'when', dir: 'desc' })} />)
    expect(
      screen.getByRole('table', {
        name: 'Your events: 1, sorted by next date, latest first. Page 1 of 1.',
      }),
    ).toBeInTheDocument()
  })

  it('names the type sort', () => {
    render(<EventsTable {...props({}, { sort: 'type' })} />)
    expect(
      screen.getByRole('table', { name: /sorted by type, habits first\./ }),
    ).toBeInTheDocument()
  })

  it('marks only the sorted column with aria-sort', () => {
    render(<EventsTable {...props({}, { sort: 'when', dir: 'desc' })} />)
    expect(header('When')).toHaveAttribute('aria-sort', 'descending')
    expect(header('Title')).not.toHaveAttribute('aria-sort')
    expect(header('Type')).not.toHaveAttribute('aria-sort')
  })

  it('sort controls flip the sorted column and sort others ascending, from page one', () => {
    render(<EventsTable {...props({ page: 2, pageCount: 2 }, { sort: 'title', page: 2 })} />)
    expect(within(header('Title')).getByRole('link', { name: 'Title' })).toHaveAttribute(
      'href',
      '/events?dir=desc',
    )
    expect(within(header('Type')).getByRole('link', { name: 'Type' })).toHaveAttribute(
      'href',
      '/events?sort=type',
    )
    expect(within(header('When')).getByRole('link', { name: 'When' })).toHaveAttribute(
      'href',
      '/events?sort=when',
    )
  })

  it('gives every sort control a 44px height', () => {
    render(<EventsTable {...props()} />)
    expect(within(header('Title')).getByRole('link')).toHaveClass('min-h-11')
  })

  it('names the unsortable columns, actions included', () => {
    render(<EventsTable {...props()} />)
    expect(header('Progress')).toBeInTheDocument()
    expect(header('Track')).toBeInTheDocument()
    expect(header('Actions')).toBeInTheDocument()
  })

  it('keeps a wide table inside its own scroll box, not the page', () => {
    render(<EventsTable {...props()} />)
    const box = screen.getByRole('table').parentElement
    expect(box).toHaveClass('overflow-auto')
    expect(box).toHaveClass('relative')
  })

  it('links to the previous and next pages, keeping the view', () => {
    render(<EventsTable {...props({ total: 45, page: 2, pageCount: 3 }, { q: 'run', page: 2 })} />)
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(within(nav).getByText('Page 2 of 3')).toBeInTheDocument()
    expect(within(nav).getByRole('link', { name: 'Previous page' })).toHaveAttribute(
      'href',
      '/events?q=run',
    )
    expect(within(nav).getByRole('link', { name: 'Next page' })).toHaveAttribute(
      'href',
      '/events?q=run&page=3',
    )
    expect(within(nav).getByRole('link', { name: 'Next page' })).toHaveClass('min-h-11')
  })

  it('has no previous link on the first page and no next link on the last', () => {
    render(<EventsTable {...props({ total: 45, page: 3, pageCount: 3 }, { page: 3 })} />)
    const nav = screen.getByRole('navigation', { name: 'Pages' })
    expect(within(nav).getByRole('link', { name: 'Previous page' })).toBeInTheDocument()
    expect(within(nav).queryByRole('link', { name: 'Next page' })).toBeNull()
  })

  it('shows no pager for a single page', () => {
    render(<EventsTable {...props()} />)
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull()
  })

  it('with nothing at all, invites a first event instead of a table', () => {
    render(<EventsTable {...props({ rows: [], total: 0 })} />)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText('No events yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plan with Cy' })).toBeInTheDocument()
  })

  it('with nothing matching, says so and links to clear the search and filters', () => {
    render(
      <EventsTable
        {...props({ rows: [], total: 0 }, { q: 'zzz', tracking: 'tracked', sort: 'when' })}
      />,
    )
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText('No events match this search and filters.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute(
      'href',
      '/events?sort=when',
    )
  })

  it('has no axe violations with rows and a pager', async () => {
    const { container } = render(<EventsTable {...props({ total: 45, page: 2, pageCount: 3 })} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations when empty', async () => {
    const { container } = render(<EventsTable {...props({ rows: [], total: 0 }, { q: 'x' })} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
