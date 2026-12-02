import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SessionLoading from './loading'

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

describe('SessionLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<SessionLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('renders a busy container at the page width (breadcrumb, header, stats, item group)', () => {
    const { container } = render(<SessionLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    expect(busy?.children).toHaveLength(4)
  })

  it('renders three item skeletons inside the item group', () => {
    const { container } = render(<SessionLoading />)
    expect(container.querySelector('.space-y-3')?.children).toHaveLength(3)
  })
})
