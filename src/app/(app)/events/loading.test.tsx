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
    // One section, like the page: header, toolbar and table 16px apart.
    expect(busy?.children).toHaveLength(1)
    expect(busy?.firstElementChild).toHaveClass('space-y-4')
  })

  it('shapes the header as one 44px row: the title and New habit', () => {
    const { container } = render(<EventsLoading />)
    const header = container.querySelector('[data-skeleton="header"]')
    expect(header).toHaveClass('flex', 'min-h-11', 'items-center')
    expect(header?.children).toHaveLength(2)
  })

  it('shapes the toolbar as 44px controls: search, then the Type and Tracking filters', () => {
    const { container } = render(<EventsLoading />)
    const toolbar = container.querySelector('[data-skeleton="toolbar"]')
    expect(toolbar).toHaveClass('flex', 'flex-wrap', 'gap-2')
    expect(toolbar?.children).toHaveLength(3)
    for (const control of toolbar?.children ?? []) expect(control).toHaveClass('h-11')
  })

  it('shapes the table as a 44px header row over hairline-ruled rows', () => {
    const { container } = render(<EventsLoading />)
    const table = container.querySelector('[data-skeleton="table"]')
    expect(table).not.toBeNull()
    const head = table?.querySelector(':scope > [data-skeleton="table-head"]')
    expect(head).toHaveClass('h-11', 'border-b', 'border-border')
    const rows = table?.querySelectorAll(':scope > [data-skeleton="row"]') ?? []
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const row of rows) expect(row).toHaveClass('min-h-15', 'border-b', 'border-border')
  })

  it('stays inside a 375px viewport: the table placeholder never sets a fixed width', () => {
    const { container } = render(<EventsLoading />)
    const table = container.querySelector('[data-skeleton="table"]')
    expect(table).toHaveClass('w-full', 'overflow-hidden')
  })
})
