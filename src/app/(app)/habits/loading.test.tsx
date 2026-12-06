import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import HabitsLoading from './loading'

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

describe('HabitsLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<HabitsLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('renders a busy skeleton at the page width and the 24px rhythm', () => {
    const { container } = render(<HabitsLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    expect(busy).not.toHaveClass('space-y-10')
    // The default view is one section: the Habits header row over its list.
    expect(busy?.children).toHaveLength(1)
    expect(busy?.firstElementChild).toHaveClass('space-y-4')
  })

  it('shapes the header as one 44px row: title, switch and New habit', () => {
    const { container } = render(<HabitsLoading />)
    const header = container.querySelector('[data-skeleton="header"]')
    expect(header).toHaveClass('flex', 'min-h-11', 'items-center')
    expect(header?.children).toHaveLength(3)
  })

  it('shapes the list as hairline-divided 48px rows, not table blocks', () => {
    const { container } = render(<HabitsLoading />)
    const list = container.querySelector('[data-skeleton="list"]')
    expect(list).toHaveClass('divide-border', 'divide-y')
    const rows = list?.querySelectorAll(':scope > [data-skeleton="row"]') ?? []
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const row of rows) {
      expect(row).toHaveClass('flex', 'min-h-12', 'items-center', 'gap-3', 'px-2', 'py-1')
    }
    // No tall table-shaped block anywhere.
    expect(container.querySelector('.h-48, .h-32')).toBeNull()
  })
})
