import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import FriendsLoading from './loading'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      exit,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly exit?: string
      readonly default?: string
    }) => (
      <div
        data-testid="view-transition"
        data-enter={enter}
        data-exit={exit}
        data-default={defaultTransition}
      >
        {children}
      </div>
    ),
  }
})

describe('FriendsLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<FriendsLoading />)

    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('renders a busy, width-matched skeleton container (title row, tab bar, row group; no filter block)', () => {
    const { container } = render(<FriendsLoading />)

    const busyContainer = container.querySelector('[aria-busy="true"]')
    expect(busyContainer).not.toBeNull()
    expect(busyContainer).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    expect(busyContainer?.children).toHaveLength(3)
  })

  it('puts the title and Add button skeletons on one row', () => {
    const { container } = render(<FriendsLoading />)

    const header = container.querySelector('[aria-busy="true"]')?.firstElementChild
    expect(header).toHaveClass(
      'flex',
      'min-h-11',
      'items-center',
      'justify-between',
      'pb-4',
      'border-b',
      'border-border',
    )
    expect(header?.children).toHaveLength(2)
  })

  it('draws the tab bar skeleton full width with a bottom border', () => {
    const { container } = render(<FriendsLoading />)

    const tabBar = container.querySelector('[aria-busy="true"]')?.children[1]
    expect(tabBar).toHaveClass('w-full', 'border-b', 'border-border')
    expect(tabBar).not.toHaveClass('w-72')
  })

  it('renders four row skeletons inside the row group', () => {
    const { container } = render(<FriendsLoading />)

    const rowGroup = container.querySelector('.space-y-2')
    expect(rowGroup?.children).toHaveLength(4)
  })
})
