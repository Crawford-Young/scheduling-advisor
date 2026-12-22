import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import CheckInLoading from './loading'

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

describe('CheckInLoading (#804)', () => {
  it('exits with the shared reveal transition', () => {
    render(<CheckInLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  // Matches the page as the sidebar opens it: one max-w-2xl column, the title
  // (no back link), the Today block, then Your days (cybond-specs#55), 24px apart.
  it('mirrors the page: a header block, the Today block, then Your days', () => {
    render(<CheckInLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild!
    expect(page).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
    expect(page.children).toHaveLength(3)
    const [header, today, yourDays] = Array.from(page.children)
    expect(header).toHaveAttribute('data-testid', 'header-skeleton')
    expect(header).toHaveClass('space-y-2')
    expect(header!.children).toHaveLength(1)
    expect(today).toHaveAttribute('data-testid', 'today-skeleton')
    expect(today).toHaveClass('space-y-4')
    expect(yourDays).toHaveAttribute('data-testid', 'your-days-skeleton')
    expect(yourDays).toHaveClass('space-y-4')
  })
})
