import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import MeLoading from './loading'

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

describe('MeLoading', () => {
  it('wraps the skeleton in an exit ViewTransition', () => {
    render(<MeLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  it('matches the page: a form-width column with the avatar, two sharing rows and four rows', () => {
    const { container } = render(<MeLoading />)
    const busy = container.querySelector('[aria-busy="true"]')
    expect(busy).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
    // The profile card's 48px avatar, a circle.
    expect(busy?.querySelectorAll('.size-12.rounded-full')).toHaveLength(1)
    // "What friends see": two rows, each a 44px Select with 8px above and below.
    expect(busy?.querySelectorAll('.h-15')).toHaveLength(2)
    // Settings, Integrations, Tokens and Sign out: 48px rows.
    expect(busy?.querySelectorAll('.h-12')).toHaveLength(4)
  })
})
