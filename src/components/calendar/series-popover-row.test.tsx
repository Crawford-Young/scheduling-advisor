import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axe } from 'jest-axe'
import { SeriesPopoverRow } from './series-popover-row'

const THEMES = ['dark', 'light'] as const
const LINK = {
  pattern: 'Every weekday',
  href: '/events?edit=series-1',
  hasVariants: false,
  timeZone: 'UTC',
  ruleDays: [1, 2, 3, 4, 5],
}

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('SeriesPopoverRow', () => {
  it('says how the series repeats and links to it', () => {
    render(<SeriesPopoverRow link={LINK} />)
    const row = screen.getByTestId('series-pattern')
    expect(row).toHaveTextContent('Repeats · Every weekday')
    expect(screen.getByRole('link', { name: 'View series' })).toHaveAttribute(
      'href',
      '/events?edit=series-1',
    )
  })

  it('keeps its icon from the accessible text', () => {
    render(<SeriesPopoverRow link={LINK} />)
    expect(screen.getByTestId('series-pattern').querySelector('svg')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
  })

  it('takes the caller’s spacing', () => {
    render(<SeriesPopoverRow link={LINK} className="px-3" />)
    expect(screen.getByTestId('series-pattern')).toHaveClass('px-3')
  })

  it('has no axe violations in either theme', async () => {
    render(
      <main>
        <SeriesPopoverRow link={LINK} />
      </main>,
    )
    for (const theme of THEMES) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})
