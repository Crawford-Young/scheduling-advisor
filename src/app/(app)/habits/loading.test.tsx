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

  it('renders a busy skeleton at the page width and section rhythm', () => {
    const { container } = render(<HabitsLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-10')
    // Habits section (heading row + table) and the Repeating events section.
    expect(busy?.children).toHaveLength(2)
  })
})
