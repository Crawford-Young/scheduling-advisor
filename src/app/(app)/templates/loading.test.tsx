import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import TemplatesLoading from './loading'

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

describe('TemplatesLoading', () => {
  it('exits with the shared reveal transition in the page container', () => {
    render(<TemplatesLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
    expect(screen.getByTestId('templates-skeleton').parentElement).toHaveClass(
      'mx-auto',
      'max-w-2xl',
    )
  })

  it("leads with a back link skeleton at BackLink's own size: 32px, 44px on phones", () => {
    render(<TemplatesLoading />)
    expect(screen.getByTestId('templates-skeleton').firstElementChild).toHaveClass(
      'h-8',
      'max-md:h-11',
    )
  })
})
