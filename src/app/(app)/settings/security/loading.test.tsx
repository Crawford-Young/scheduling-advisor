import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import SecurityLoading from './loading'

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

describe('SecurityLoading', () => {
  it('exits with the shared reveal transition in the page container', () => {
    render(<SecurityLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
    expect(screen.getByTestId('security-skeleton').parentElement).toHaveClass(
      'mx-auto',
      'max-w-2xl',
    )
  })

  it('keeps room for the back link above the title', () => {
    render(<SecurityLoading />)
    const [back, title] = screen.getByTestId('security-skeleton').children
    expect(back).toHaveClass('h-8', 'w-24')
    expect(title).toHaveClass('h-8', 'w-40')
  })
})
