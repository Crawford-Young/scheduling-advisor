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
      name: 'Your events: 45, sorted by next date, soonest first. Page 2 of 3.',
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

  it('names the title sort', () => {
    render(<EventsTable {...props({}, { sort: 'title', dir: 'desc' })} />)
    expect(screen.getByRole('table', { name: /sorted by title, Z to A\./ })).toBeInTheDocument()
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
      '/events?sort=title&dir=desc',
    )
    expect(within(header('Type')).getByRole('link', { name: 'Type' })).toHaveAttribute(
      'href',
      '/events?sort=type',
    )
    // "When" ascending is the default view, so its link is the bare path.
    expect(within(header('When')).getByRole('link', { name: 'When' })).toHaveAttribute(
      'href',
      '/events',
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

  it('shows the table only from sm up: phones get the card list instead', () => {
    render(<EventsTable {...props()} />)
    const box = screen.getByRole('table').parentElement
    expect(box?.parentElement).toHaveClass('hidden', 'sm:block')
  })

  it('on phones, lists one card per entry under the same name as the table', () => {
    render(<EventsTable {...props({ total: 45, page: 2, pageCount: 3 })} />)
    const list = screen.getByRole('list', {
      name: 'Your events: 45, sorted by next date, soonest first. Page 2 of 3.',
    })
    expect(list).toHaveClass('sm:hidden')
    const cards = within(list).getAllByRole('listitem')
    expect(cards).toHaveLength(2)
    expect(within(cards[0]!).getByRole('heading', { name: 'Morning run' })).toBeInTheDocument()
    expect(within(cards[1]!).getByRole('heading', { name: 'Dentist' })).toBeInTheDocument()
    // Each card carries its own switch and actions, so nothing sits off-screen.
    expect(within(cards[0]!).getByRole('switch', { name: 'Track Morning run' })).toBeInTheDocument()
    expect(
      within(cards[1]!).getByRole('button', { name: 'Delete event: Dentist' }),
    ).toBeInTheDocument()
  })

  it('on phones, sorts from a row of links that flip the sorted key, like the headers', () => {
    render(<EventsTable {...props({ page: 2, pageCount: 2 }, { sort: 'title', page: 2 })} />)
    const nav = screen.getByRole('navigation', { name: 'Sort' })
    expect(nav).toHaveClass('sm:hidden')
    expect(within(nav).getByRole('link', { name: 'Title, A to Z' })).toHaveAttribute(
      'href',
      '/events?sort=title&dir=desc',
    )
    expect(within(nav).getByRole('link', { name: 'Type' })).toHaveAttribute(
      'href',
      '/events?sort=type',
    )
    expect(within(nav).getByRole('link', { name: 'When' })).toHaveAttribute('href', '/events')
  })

  it('marks the phone sort link in use, with its direction in the name', () => {
    render(<EventsTable {...props({}, { sort: 'when', dir: 'desc' })} />)
    const nav = screen.getByRole('navigation', { name: 'Sort' })
    const current = within(nav).getByRole('link', { name: 'When, latest first' })
    expect(current).toHaveAttribute('aria-current', 'true')
    // Flipping back lands on the default view.
    expect(current).toHaveAttribute('href', '/events')
    expect(within(nav).getByRole('link', { name: 'Title' })).not.toHaveAttribute('aria-current')
    expect(within(nav).getByRole('link', { name: 'Type' })).toHaveAttribute(
      'href',
      '/events?sort=type',
    )
  })

  it('names the type direction on the phone sort link', () => {
    render(<EventsTable {...props({}, { sort: 'type', dir: 'desc' })} />)
    const nav = screen.getByRole('navigation', { name: 'Sort' })
    expect(within(nav).getByRole('link', { name: 'Type, one-offs first' })).toBeInTheDocument()
  })

  it('gives every phone sort link a 44px target', () => {
    render(<EventsTable {...props()} />)
    const nav = screen.getByRole('navigation', { name: 'Sort' })
    for (const link of within(nav).getAllByRole('link')) expect(link).toHaveClass('min-h-11')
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
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Sort' })).toBeNull()
    expect(screen.getByText('No events yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Plan with Cy' })).toBeInTheDocument()
  })

  it('with nothing matching, says so and links to clear the search and filters', () => {
    render(
      <EventsTable
        {...props({ rows: [], total: 0 }, { q: 'zzz', tracking: 'tracked', sort: 'title' })}
      />,
    )
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.getByText('No events match this search and filters.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear filters' })).toHaveAttribute(
      'href',
      '/events?sort=title',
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
