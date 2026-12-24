import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { ForGoals } from './for-goals'

const MARATHON = { id: 'goal-1', title: 'Run a marathon' }
const WEIGHT = { id: 'goal-2', title: 'Lose weight' }

describe('ForGoals', () => {
  it('reads "for:" then each goal as a link to its page, comma separated', () => {
    const { container } = render(<ForGoals goals={[MARATHON, WEIGHT]} />)
    expect(container).toHaveTextContent(/^for: Run a marathon, Lose weight$/)
    expect(screen.getByRole('link', { name: 'Run a marathon' })).toHaveAttribute(
      'href',
      '/goals/goal-1',
    )
    expect(screen.getByRole('link', { name: 'Lose weight' })).toHaveAttribute(
      'href',
      '/goals/goal-2',
    )
  })

  it('renders nothing for no goals', () => {
    const { container } = render(<ForGoals goals={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('is a small muted line, and takes an extra class', () => {
    render(<ForGoals goals={[MARATHON]} className="mt-1" />)
    const line = screen.getByText(/^for:/)
    expect(line).toHaveClass('text-muted-foreground', 'text-xs', 'mt-1')
  })

  it('underlines its links, so they never rely on colour alone', () => {
    render(<ForGoals goals={[MARATHON]} />)
    expect(screen.getByRole('link', { name: 'Run a marathon' })).toHaveClass('underline')
  })

  it.each(['dark', 'light'])('has no axe violations (%s theme)', async (theme) => {
    document.documentElement.className = theme
    const { container } = render(<ForGoals goals={[MARATHON, WEIGHT]} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('ForGoals: one long unbroken word', () => {
  it('breaks a goal title anywhere', () => {
    const word = 'w'.repeat(80)
    render(<ForGoals goals={[{ id: 'goal-1', title: word }]} />)
    expect(screen.getByText(/^for:/)).toHaveClass('wrap-anywhere')
  })
})
