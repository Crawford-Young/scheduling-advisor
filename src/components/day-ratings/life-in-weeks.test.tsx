import { render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { LIFE_EXPECTANCY_YEARS, LIFE_WEEKS_PER_ROW } from '@/lib/day-rating-views'
import { LifeInWeeksView } from './life-in-weeks'

const TODAY = '2026-12-07'
const AXE_TIMEOUT_MS = 90_000
const BIRTH_YEAR = 1990
const AXE_ROWS_PER_COPY = 10

function renderLife(): ReturnType<typeof render> {
  return render(
    <LifeInWeeksView
      birthYear={BIRTH_YEAR}
      today={TODAY}
      ratings={[
        { date: '2026-11-26', rating: 3 },
        { date: '2026-11-27', rating: 4 },
      ]}
    />,
  )
}

function grid(): HTMLElement {
  return screen.getByRole('grid', { name: 'Your life in weeks' })
}

describe('LifeInWeeksView', () => {
  it('is one row per year of an average life, 52 squares a row, described by its summary', () => {
    renderLife()
    const rows = within(grid()).getAllByRole('row')
    expect(rows).toHaveLength(Math.ceil(LIFE_EXPECTANCY_YEARS))
    expect(within(rows[0]!).getAllByRole('gridcell')).toHaveLength(LIFE_WEEKS_PER_ROW)
    const summary = screen.getByText(/^Week 1,921 of .* in an average life of/)
    expect(summary).toHaveTextContent('2 days rated, average 3.5.')
    expect(grid()).toHaveAttribute('aria-describedby', summary.id)
  })

  it('colours a lived week by its average, greys an unrated one, outlines the future', () => {
    renderLife()
    const rated = screen.getByRole('gridcell', {
      name: 'Week of November 26, 2026: average 3.5, Good',
    })
    expect(rated).toHaveClass('bg-rating-4')
    expect(rated).toHaveAttribute('data-state', 'rated')
    const unrated = screen.getByRole('gridcell', { name: 'Week of January 1, 1990: not rated' })
    expect(unrated).toHaveClass('bg-rating-none')
    const ahead = screen.getByRole('gridcell', { name: 'Week of December 10, 2026: ahead' })
    expect(ahead).toHaveClass('border', 'border-muted-foreground')
    expect(ahead).not.toHaveClass('bg-rating-none')
  })

  it('makes this week the one tab stop', () => {
    renderLife()
    const stops = within(grid())
      .getAllByRole('gridcell')
      .filter((cell) => cell.tabIndex === 0)
    expect(stops).toEqual([
      screen.getByRole('gridcell', { name: 'Week of December 3, 2026: not rated' }),
    ])
  })

  it('labels every tenth year for the eye only', () => {
    renderLife()
    const labels = Array.from(grid().querySelectorAll('[data-age]'))
    expect(labels.every((label) => label.getAttribute('aria-hidden') === 'true')).toBe(true)
    expect(labels.map((label) => label.textContent).filter(Boolean)).toEqual([
      '0',
      '10',
      '20',
      '30',
      '40',
      '50',
      '60',
      '70',
    ])
  })

  // WCAG 2.2 target size (2.5.8): 12px squares pass by the spacing exception
  // only when each is 24px from its neighbours, so size-3 + gap-3; the 52
  // columns then scroll sideways, from the first week of the year.
  it('puts the 12px squares 24px apart and scrolls sideways from the start', () => {
    renderLife()
    expect(grid()).toHaveClass('gap-3')
    for (const row of within(grid()).getAllByRole('row')) expect(row).toHaveClass('gap-3')
    expect(screen.getByRole('gridcell', { name: /^Week of December 3, 2026/ })).toHaveClass(
      'size-3',
    )
    expect(grid().parentElement).toHaveClass('relative', 'overflow-x-auto')
  })

  // ~3,800 cells. axe's cost in happy-dom grows with the square of the cell count (74 rows took
  // ~25 s, 20 rows ~2 s; #810), so every rule runs on copies of the grid holding a few rows each:
  // the rows together cover every cell, and each copy keeps the grid element around its rows.
  it('has no axe violations', { timeout: AXE_TIMEOUT_MS }, async () => {
    const { container, unmount } = renderLife()
    const allRows = container.querySelectorAll('[role="row"]')
    const copies: HTMLElement[] = []
    for (let first = 0; first < allRows.length; first += AXE_ROWS_PER_COPY) {
      const copy = container.cloneNode(true) as HTMLElement
      const rows = Array.from(copy.querySelectorAll('[role="row"]'))
      rows.forEach((row, index) => {
        if (index < first || index >= first + AXE_ROWS_PER_COPY) row.remove()
      })
      copies.push(copy)
    }
    unmount()
    for (const copy of copies) {
      document.body.append(copy)
      try {
        expect(await axe(copy)).toHaveNoViolations()
      } finally {
        copy.remove()
      }
    }
  })
})
