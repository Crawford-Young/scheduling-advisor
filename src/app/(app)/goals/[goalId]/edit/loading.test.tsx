import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import EditGoalLoading from './loading'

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

describe('EditGoalLoading', () => {
  it('exits with the shared reveal transition in the form container', () => {
    render(<EditGoalLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
    expect(screen.getByTestId('edit-goal-skeleton')).toHaveClass('mx-auto', 'max-w-2xl')
  })
})
