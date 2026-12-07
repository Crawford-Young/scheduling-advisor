import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { buildYearHeatmap } from '@/lib/day-rating-views'
import { YearHeatmapView } from './year-heatmap'

// Monday 7 December 2026: the last column holds only today.
const TODAY = '2026-12-07'

function renderMap(): ReturnType<typeof render> {
  return render(
    <YearHeatmapView
      heatmap={buildYearHeatmap(TODAY, [
        { date: '2026-12-01', rating: 4 },
        { date: '2026-11-30', rating: 1 },
      ])}
    />,
  )
}

function grid(): HTMLElement {
  return screen.getByRole('grid', { name: 'Your year of days' })
}

describe('YearHeatmapView', () => {
  it('is a grid of seven weekday rows, described by its summary', () => {
    renderMap()
    expect(within(grid()).getAllByRole('row')).toHaveLength(7)
    const summary = screen.getByText('2 days rated, average 2.5')
    expect(grid()).toHaveAttribute('aria-describedby', summary.id)
  })

  it('names each day by its date and rating, or "not rated"', () => {
    renderMap()
    expect(
      screen.getByRole('gridcell', { name: 'Tuesday, December 1, 2026: 4 of 5, Good' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('gridcell', { name: 'Wednesday, December 2, 2026: not rated' }),
    ).toBeInTheDocument()
  })

  it('fills rated days with their rating token, unrated days grey', () => {
    renderMap()
    const good = screen.getByRole('gridcell', { name: /December 1, 2026/ })
    expect(good).toHaveClass('bg-rating-4')
    expect(good).toHaveAttribute('data-rating', '4')
    const rough = screen.getByRole('gridcell', { name: /November 30, 2026/ })
    expect(rough).toHaveClass('bg-rating-1')
    const unrated = screen.getByRole('gridcell', { name: /December 2, 2026/ })
    expect(unrated).toHaveClass('bg-muted-foreground/30')
    expect(unrated).not.toHaveAttribute('data-rating')
  })

  it('has one tab stop, today, and leaves the days after today blank and unfocusable', () => {
    renderMap()
    const cells = within(grid()).getAllByRole('gridcell')
    expect(cells.filter((cell) => cell.tabIndex === 0)).toEqual([
      screen.getByRole('gridcell', { name: /^Monday, December 7, 2026/ }),
    ])
    const blanks = cells.filter((cell) => !cell.hasAttribute('aria-label'))
    expect(blanks).toHaveLength(6)
    for (const blank of blanks) {
      expect(blank).not.toHaveAttribute('tabindex')
      expect(blank).not.toHaveAttribute('data-cell')
    }
  })

  it('scrolls sideways inside its own box, with hidden month and weekday labels', () => {
    renderMap()
    const scroller = grid().parentElement!
    expect(scroller).toHaveClass('relative', 'overflow-x-auto')
    const months = scroller.querySelector('[data-months]')!
    expect(months).toHaveAttribute('aria-hidden', 'true')
    expect(months).toHaveTextContent('Jan')
    const weekdays = scroller.parentElement!.querySelector('[data-weekdays]')!
    expect(weekdays).toHaveAttribute('aria-hidden', 'true')
    expect(weekdays).toHaveTextContent('MonWedFri')
  })

  it('sizes cells in rem', () => {
    renderMap()
    expect(screen.getByRole('gridcell', { name: /December 2, 2026/ })).toHaveClass('size-3')
  })

  it('has no axe violations', async () => {
    const { container } = renderMap()
    expect(await axe(container)).toHaveNoViolations()
  })
})
