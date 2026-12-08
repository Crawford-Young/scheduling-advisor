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

  // Matches the page: sections 24px apart, the Today check-in first, then the
  // filter row 16px over the table, then Your days (cybond-specs#34).
  it('mirrors the page: a Today block, the filters and table, then Your days', () => {
    render(<ReflectionsLoading />)
    const page = screen.getByTestId('view-transition').firstElementChild!
    expect(page).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    const [today, list, yourDays] = Array.from(page.children)
    expect(page.children).toHaveLength(3)
    expect(today).toHaveAttribute('data-testid', 'today-skeleton')
    expect(list).toHaveClass('space-y-4')
    expect(yourDays).toHaveAttribute('data-testid', 'your-days-skeleton')
    expect(yourDays).toHaveClass('space-y-4')
  })
})
