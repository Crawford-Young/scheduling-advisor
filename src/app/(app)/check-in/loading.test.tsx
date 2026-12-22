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
  // (no back link), then the Today block 24px below.
  it('mirrors the page: a header block, then the Today block', () => {
    render(<CheckInLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild!
    expect(page).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
    expect(page.children).toHaveLength(2)
    const [header, today] = Array.from(page.children)
    expect(header).toHaveAttribute('data-testid', 'header-skeleton')
    expect(header).toHaveClass('space-y-2')
    expect(header!.children).toHaveLength(1)
    expect(today).toHaveAttribute('data-testid', 'today-skeleton')
    expect(today).toHaveClass('space-y-4')
  })
})
