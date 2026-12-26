import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EventsList } from '@/components/events/events-list'
import { DEFAULT_EVENTS_VIEW } from '@/lib/events-view'
import EventsLoading from './loading'

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock('@/server/actions/series-added', () => ({ countAddedEvents: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn(), deleteSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series-merge', () => ({ undoSeriesMerge: vi.fn() }))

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

describe('EventsLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<EventsLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('renders a busy skeleton at the page width and the 24px rhythm', () => {
    const { container } = render(<EventsLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    // One section, like the page: header, toolbar and list 16px apart.
    expect(busy?.children).toHaveLength(1)
    expect(busy?.firstElementChild).toHaveClass('space-y-4')
  })

  it('shapes the header as one 44px row: the title, Merge series and New habit', () => {
    const { container } = render(<EventsLoading />)
    const header = container.querySelector('[data-skeleton="header"]')
    expect(header).toHaveClass('flex', 'min-h-11', 'items-center')
    expect(header?.children).toHaveLength(3)
    // Merge series (cybond-specs#57): a 44px outline button between the two.
    expect(header?.children[1]).toHaveAttribute('data-skeleton', 'merge')
    expect(header?.children[1]).toHaveClass('h-11', 'w-36')
  })

  it('shapes the toolbar as 44px controls: search, then the Type, Tracking and Sort filters', () => {
    const { container } = render(<EventsLoading />)
    const toolbar = container.querySelector('[data-skeleton="toolbar"]')
    expect(toolbar).toHaveClass('flex', 'flex-wrap', 'gap-2')
    expect(toolbar?.children).toHaveLength(2)
    const filters = toolbar?.querySelector(':scope > [data-skeleton="filters"]')
    expect(filters).toHaveClass('grid', 'w-full', 'grid-cols-2', 'gap-2', 'sm:contents')
    expect(filters?.children).toHaveLength(3)
    expect(filters?.lastElementChild).toHaveClass('col-span-2')
    for (const control of [toolbar?.firstElementChild, ...(filters?.children ?? [])]) {
      expect(control).toHaveClass('h-11')
    }
  })

  it('shapes the jump chips as a row of three 44px pills over the groups', () => {
    const { container } = render(<EventsLoading />)
    const chips = container.querySelector('[data-skeleton="chips"]')
    expect(chips).toHaveClass('flex', 'flex-wrap', 'gap-2')
    expect(chips?.children).toHaveLength(3)
    for (const chip of chips?.children ?? []) expect(chip).toHaveClass('h-11', 'rounded-full')
    expect(chips?.nextElementSibling).toHaveAttribute('data-skeleton', 'groups')
  })

  it('makes its chip row the height of the real one, so nothing shifts as the list lands', () => {
    const real = render(
      <EventsList
        groups={{
          recurring: { rows: [], count: 1 },
          upcoming: { rows: [], count: 1 },
          past: { rows: [], count: 1 },
        }}
        view={DEFAULT_EVENTS_VIEW}
        use24h={false}
        shareDetailsByDefault={false}
        timeZone="UTC"
      />,
    )
    const realRow = screen.getByRole('navigation', { name: 'Event groups' })
    const heights = Array.from(
      realRow.children,
      (chip) => /\bmin-h-(\d+)\b/.exec(chip.className)?.[1],
    )
    const rowClasses = realRow.className.split(' ')
    real.unmount()

    const { container } = render(<EventsLoading />)
    const row = container.querySelector('[data-skeleton="chips"]')
    expect(row).toHaveClass(...rowClasses)
    expect(
      Array.from(row?.children ?? [], (chip) => /\bh-(\d+)\b/.exec(chip.className)?.[1]),
    ).toEqual(heights)
    expect(heights).toEqual(['11', '11', '11'])
  })

  it('sits each group’s first entry right under its heading, as the list does', () => {
    const { container } = render(<EventsLoading />)
    for (const group of container.querySelectorAll('[data-skeleton="group"]')) {
      expect(group).not.toHaveClass('space-y-2')
      // `first:pt-0` only bites when the first entry is its parent's first child.
      const first = group.querySelector('[data-skeleton="entry"]')
      expect(first?.parentElement?.firstElementChild).toBe(first)
      expect(first).toHaveClass('first:pt-0')
    }
  })

  it('shapes the list as group headers over hairline-ruled entries, one DOM for every width', () => {
    const { container } = render(<EventsLoading />)
    const groups = container.querySelectorAll('[data-skeleton="group"]')
    expect(groups.length).toBeGreaterThanOrEqual(2)
    for (const group of groups) {
      expect(group.querySelector(':scope > [data-skeleton="group-head"]')).toHaveClass(
        'flex',
        'min-h-11',
        'items-center',
      )
      const entries = group.querySelectorAll('[data-skeleton="entry"]')
      expect(entries.length).toBeGreaterThanOrEqual(2)
      for (const entry of entries) {
        // The entry card's own grid: two columns on phones, one row of five from sm.
        expect(entry).toHaveClass(
          'grid',
          'grid-cols-[minmax(0,1fr)_auto]',
          'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_auto_auto]',
          'border-b',
          'border-border',
        )
      }
    }
  })

  it('has no sort row, no table head and no width-only variants (#802)', () => {
    const { container } = render(<EventsLoading />)
    for (const gone of ['sort', 'cards', 'table', 'table-head', 'row']) {
      expect(container.querySelector(`[data-skeleton="${gone}"]`)).toBeNull()
    }
    expect(container.innerHTML).not.toMatch(/sm:hidden|hidden sm:block/)
  })

  it('stays inside a 375px viewport: no placeholder sets a fixed pixel width', () => {
    const { container } = render(<EventsLoading />)
    expect(container.innerHTML).not.toMatch(/\[\d+px\]/)
  })
})
