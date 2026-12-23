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

  // A visit from the sidebar has no back link, so the skeleton holds no room for one.
  it('leads with the title skeleton, with none for a back link', () => {
    render(<TemplatesLoading />)
    const skeleton = screen.getByTestId('templates-skeleton')
    // Heading and New template share the first row, as on the page.
    const header = skeleton.firstElementChild
    expect(header).toHaveClass('justify-between')
    expect(header?.firstElementChild).toHaveClass('h-8', 'w-40')
    expect(header?.children).toHaveLength(2)
    expect(skeleton.querySelector('.w-16')).toBeNull()
  })
})
