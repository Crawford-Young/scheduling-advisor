import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import EventsLoading from './loading'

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

  it('shapes the toolbar as 44px controls: search and Sort, then Type and Tracking', () => {
    const { container } = render(<EventsLoading />)
    const toolbar = container.querySelector('[data-skeleton="toolbar"]')
    expect(toolbar).toHaveClass('flex', 'flex-wrap', 'gap-2')
    expect(toolbar?.children).toHaveLength(3)
    const [search, sort, filters] = toolbar!.children
    // Search and Sort share the first line at every width.
    expect(search).toHaveClass('h-11', 'flex-1')
    expect(sort).toHaveClass('h-11', 'w-32')
    expect(filters).toHaveClass('grid', 'w-full', 'grid-cols-2', 'gap-2', 'sm:contents')
    expect(filters!.children).toHaveLength(2)
    for (const control of filters!.children) expect(control).toHaveClass('h-11')
  })

  it('has the groups right under the toolbar, with no row of links between', () => {
    const { container } = render(<EventsLoading />)
    expect(container.querySelector('[data-skeleton="chips"]')).toBeNull()
    expect(
      container.querySelector('[data-skeleton="toolbar"]')?.nextElementSibling,
    ).toHaveAttribute('data-skeleton', 'groups')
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
        // The entry's own grid: two lines, one line of six columns from xl.
        expect(entry).toHaveClass(
          'grid',
          'grid-cols-[2.75rem_minmax(0,1fr)_auto_2.75rem]',
          'xl:grid-cols-[2.75rem_minmax(0,2fr)_minmax(0,3fr)_3.5rem_2.75rem_11rem]',
          'xl:py-0',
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
