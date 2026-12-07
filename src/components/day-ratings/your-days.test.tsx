import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { YourDays } from './your-days'

const TODAY = '2026-12-07'
const AXE_TIMEOUT_MS = 90_000
const RATINGS = [{ date: '2026-12-01', rating: 4 }] as const

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'Your days' })
}

describe('YourDays', () => {
  it('without a birth year: the year heatmap alone, and where to add the year', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    expect(within(section()).getByRole('grid', { name: 'Your year of days' })).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('grid', { name: 'Your life in weeks' })).toBeNull()
    const link = within(section()).getByRole('link', { name: 'Settings' })
    expect(link).toHaveAttribute('href', '/settings#profile')
    expect(section()).toHaveTextContent(
      'Add your birth year in Settings to see your life in weeks.',
    )
  })

  it('carries the rating legend and a key to the grey squares', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    expect(within(section()).getByRole('list', { name: 'Rating colours' })).toBeInTheDocument()
    const key = within(section()).getByRole('list', { name: 'Other squares' })
    expect(
      within(key)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Not rated'])
  })

  it('with a birth year: Year first, Life in weeks a tab away', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={1990} ratings={RATINGS} />)
    const tabs = within(section()).getByRole('tablist', { name: 'Your days views' })
    expect(within(tabs).getByRole('tab', { name: 'Year' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('grid', { name: 'Your year of days' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull()

    await user.click(within(tabs).getByRole('tab', { name: 'Life in weeks' }))
    expect(screen.getByRole('grid', { name: 'Your life in weeks' })).toBeInTheDocument()
    expect(screen.queryByRole('grid', { name: 'Your year of days' })).toBeNull()
    const key = within(section()).getByRole('list', { name: 'Other squares' })
    expect(
      within(key)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Not rated', 'Ahead'])
    // The key paints its swatches the way the grid paints its squares.
    const [notRated, ahead] = within(key)
      .getAllByRole('listitem')
      .map((li) => li.querySelector('span'))
    expect(notRated).toHaveClass('bg-rating-none')
    expect(ahead).toHaveClass('border', 'border-muted-foreground')
    expect(ahead).not.toHaveClass('bg-rating-none')
  })

  it('gives each tab a 44 px target', () => {
    render(<YourDays today={TODAY} birthYear={1990} ratings={RATINGS} />)
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveClass('min-h-11')
  })

  // ~3,800 cells in the life view: axe in happy-dom needs well over 5 s.
  it('has no axe violations in either view', { timeout: AXE_TIMEOUT_MS }, async () => {
    const user = userEvent.setup()
    const { container } = render(<YourDays today={TODAY} birthYear={1990} ratings={RATINGS} />)
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('tab', { name: 'Life in weeks' }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
