import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ReflectionsLoading from './loading'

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

describe('ReflectionsLoading', () => {
  it('exits with the shared reveal transition', () => {
    render(<ReflectionsLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
  })

  // Matches the page: the filter row 16px over the table, and nothing under it
  // (Your days is on /check-in, cybond-specs#55).
  it('mirrors the page: the filters, then the table', () => {
    render(<ReflectionsLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild!
    expect(page).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-4')
    expect(page.children).toHaveLength(2)
    expect(screen.queryByTestId('today-skeleton')).toBeNull()
    expect(screen.queryByTestId('your-days-skeleton')).toBeNull()
  })
})
