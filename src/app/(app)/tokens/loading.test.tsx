import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import TokensLoading from './loading'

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

describe('TokensLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<TokensLoading />)

    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('renders a busy skeleton container at the page max-w-5xl width', () => {
    const { container } = render(<TokensLoading />)

    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).not.toBeNull()
    expect(busy).toHaveClass('mx-auto', 'max-w-5xl')
    expect(busy?.querySelectorAll('[class*="h-"]').length).toBeGreaterThan(0)
  })
})
