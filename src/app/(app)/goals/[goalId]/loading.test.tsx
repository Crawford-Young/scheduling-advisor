import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import GoalLoading from './loading'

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

describe('GoalLoading', () => {
  it('exits with the shared reveal transition in the page container', () => {
    render(<GoalLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
    expect(screen.getByTestId('goal-skeleton').parentElement).toHaveClass(
      'mx-auto',
      'max-w-5xl',
      'space-y-6',
    )
  })
})

describe('GoalLoading back link', () => {
  it('holds a 44px place for the way back', () => {
    render(<GoalLoading />)
    expect(screen.getByTestId('goal-skeleton').firstElementChild).toHaveClass('h-11')
  })
})
