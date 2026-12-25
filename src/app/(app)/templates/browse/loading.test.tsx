import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import BrowseTemplatesLoading from './loading'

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

describe('BrowseTemplatesLoading', () => {
  it('exits with the shared reveal transition in the page container', () => {
    render(<BrowseTemplatesLoading />)
    expect(screen.getByTestId('view-transition')).toHaveAttribute('data-exit', 'reveal-exit')
    expect(screen.getByTestId('browse-templates-skeleton').parentElement).toHaveClass(
      'mx-auto',
      'max-w-2xl',
    )
  })

  it('leads with room for the back link, then the title', () => {
    render(<BrowseTemplatesLoading />)
    const skeleton = screen.getByTestId('browse-templates-skeleton')
    expect(skeleton.children[0]).toHaveClass('h-11', 'md:h-9')
    expect(skeleton.children[1]).toHaveClass('h-8')
  })
})
