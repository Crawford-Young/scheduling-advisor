import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { SearchX } from 'lucide-react'
import { describe, expect, it } from 'vitest'
import { EmptyPanel } from './empty-panel'

describe('EmptyPanel', () => {
  it('shows a heading, one line of detail and an action', () => {
    render(
      <EmptyPanel
        icon={SearchX}
        title="Nothing here"
        description="Try another search."
        action={<button type="button">Do it</button>}
      />,
    )
    expect(screen.getByText('Nothing here')).toBeInTheDocument()
    expect(screen.getByText('Try another search.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Do it' })).toBeInTheDocument()
  })

  it('renders the heading as a paragraph by default and as h2 when asked', () => {
    const { rerender } = render(<EmptyPanel icon={SearchX} title="Nothing here" />)
    expect(screen.queryByRole('heading')).not.toBeInTheDocument()
    rerender(<EmptyPanel icon={SearchX} title="Nothing here" headingLevel={2} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Nothing here' })).toBeInTheDocument()
  })

  it('leaves out the detail line and the action when not given', () => {
    const { container } = render(<EmptyPanel icon={SearchX} title="Nothing here" />)
    expect(container.querySelectorAll('p')).toHaveLength(1)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('keeps the icon decorative', () => {
    const { container } = render(<EmptyPanel icon={SearchX} title="Nothing here" />)
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('passes a test id and extra classes to its container', () => {
    render(<EmptyPanel icon={SearchX} title="Nothing here" testId="x-empty" className="border" />)
    expect(screen.getByTestId('x-empty')).toHaveClass('border')
  })

  it('has no axe violations', async () => {
    const { container } = render(
      <EmptyPanel
        icon={SearchX}
        title="Nothing here"
        description="Try another search."
        action={<button type="button">Do it</button>}
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
