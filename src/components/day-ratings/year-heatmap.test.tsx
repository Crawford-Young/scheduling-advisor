import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { buildYearHeatmap } from '@/lib/day-rating-views'
import { YearHeatmapView } from './year-heatmap'

// Monday 7 December 2026: the last column holds only today.
const TODAY = '2026-12-07'

const LISTS_HINT =
  'The lists below hold the same days as full-size rows, and "Look up a day" reads any square.'

/** A year with one day rated 60 days back, past the edit window. */
function renderOldRated(onEditDay?: (date: string) => void): ReturnType<typeof render> {
  return render(
    <YearHeatmapView
      heatmap={buildYearHeatmap(TODAY, [{ date: '2026-10-08', rating: 5 }])}
      onEditDay={onEditDay}
    />,
  )
}

function renderMap(onEditDay?: (date: string) => void): ReturnType<typeof render> {
  return render(
    <YearHeatmapView
      heatmap={buildYearHeatmap(TODAY, [
        { date: '2026-12-01', rating: 4 },
        { date: '2026-11-30', rating: 1 },
      ])}
      onEditDay={onEditDay}
    />,
  )
}

function grid(): HTMLElement {
  return screen.getByRole('grid', { name: 'Your year of days' })
}

function day(name: RegExp): HTMLElement {
  return screen.getByRole('gridcell', { name })
}

describe('YearHeatmapView', () => {
  it('is a grid of seven weekday rows, described by its summary', () => {
    renderMap()
    expect(within(grid()).getAllByRole('row')).toHaveLength(7)
    const summary = screen.getByText('2 days rated, average 2.5')
    expect(grid()).toHaveAttribute('aria-describedby', summary.id)
  })

  it('names each day by its date and rating, "not rated yet" or "missed"', () => {
    renderMap()
    expect(
      screen.getByRole('gridcell', { name: 'Tuesday, December 1, 2026: 4 of 5, Good' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('gridcell', { name: 'Wednesday, December 2, 2026: missed' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('gridcell', { name: 'Sunday, December 6, 2026: not rated yet' }),
    ).toBeInTheDocument()
  })

  it('fills rated days with their rating token and missed days grey', () => {
    renderMap()
    const good = day(/December 1, 2026/)
    expect(good).toHaveClass('bg-rating-4')
    expect(good).toHaveAttribute('data-rating', '4')
    expect(good).toHaveAttribute('data-state', 'rated')
    expect(day(/November 30, 2026/)).toHaveClass('bg-rating-1')
    const missed = day(/December 2, 2026/)
    expect(missed).toHaveClass('bg-rating-none')
    expect(missed).not.toHaveAttribute('data-rating')
    expect(missed).toHaveAttribute('data-state', 'missed')
  })

  it('outlines today and yesterday while they are still open, never filled grey', () => {
    renderMap()
    for (const open of [day(/^Monday, December 7, 2026/), day(/^Sunday, December 6, 2026/)]) {
      expect(open).toHaveAttribute('data-state', 'open')
      expect(open).toHaveClass('border', 'border-muted-foreground')
      expect(open).not.toHaveClass('bg-rating-none')
    }
  })

  it('has one tab stop, today, and leaves the days after today blank and unfocusable', () => {
    renderMap()
    const cells = within(grid()).getAllByRole('gridcell')
    expect(cells.filter((cell) => cell.tabIndex === 0)).toEqual([day(/^Monday, December 7, 2026/)])
    const blanks = cells.filter((cell) => !cell.hasAttribute('aria-label'))
    expect(blanks).toHaveLength(6)
    for (const blank of blanks) {
      expect(blank).not.toHaveAttribute('tabindex')
      expect(blank).not.toHaveAttribute('data-cell')
    }
  })

  it('without onEditDay, every day is view-only', () => {
    renderMap()
    expect(day(/December 6, 2026/)).not.toHaveAttribute('aria-haspopup')
    expect(screen.getByText('Tap or focus a square to read its day.')).toBeInTheDocument()
  })

  it('names no day to tap while there is none, on the first day', () => {
    render(<YearHeatmapView heatmap={buildYearHeatmap(TODAY, [], TODAY)} onEditDay={vi.fn()} />)
    expect(screen.queryByText(/Tap yesterday/)).not.toBeInTheDocument()
    expect(screen.getByText('Tap or focus a square to read its day.')).toBeInTheDocument()
  })

  it.each([
    ['2026-12-06', 'Tap yesterday to rate it. "Look up a day" reads any square.'],
    ['2026-12-03', `Tap yesterday or any day up to 4 days back to rate it. ${LISTS_HINT}`],
  ])('names only the days and lists there are, from %s on', (firstDay, words) => {
    render(<YearHeatmapView heatmap={buildYearHeatmap(TODAY, [], firstDay)} onEditDay={vi.fn()} />)
    expect(screen.getByText(words)).toBeInTheDocument()
  })

  it('names an older rated day once there is one', () => {
    renderOldRated(vi.fn())
    expect(
      screen.getByText(
        `Tap yesterday or any day up to 30 days back to rate it, or an older rated day to read it. ${LISTS_HINT}`,
      ),
    ).toBeInTheDocument()
  })

  it('opens a day from the last 30 by tap or Enter; older days stay view-only', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderMap(onEditDay)
    expect(
      screen.getByText(`Tap yesterday or any day up to 30 days back to rate it. ${LISTS_HINT}`),
    ).toBeInTheDocument()
    // Day 30 back opens a dialog; day 31 back does not.
    const lastEditable = day(/November 7, 2026/)
    const viewOnly = day(/November 6, 2026/)
    expect(lastEditable).toHaveAttribute('aria-haspopup', 'dialog')
    expect(viewOnly).not.toHaveAttribute('aria-haspopup')

    await user.click(lastEditable)
    expect(onEditDay).toHaveBeenLastCalledWith('2026-11-07', lastEditable)
    await user.click(viewOnly)
    expect(onEditDay).toHaveBeenCalledTimes(1)
  })

  it('opens a rated day past the edit window, by tap, Enter or Space, for reading', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderOldRated(onEditDay)
    const oldRated = day(/^Thursday, October 8, 2026: 5 of 5, Great/)
    expect(oldRated).toHaveAttribute('aria-haspopup', 'dialog')
    await user.click(oldRated)
    expect(onEditDay).toHaveBeenLastCalledWith('2026-10-08', oldRated)
    act(() => oldRated.focus())
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onEditDay).toHaveBeenCalledTimes(3)
    // Its unrated neighbour has nothing to read.
    const oldMissed = day(/^Friday, October 9, 2026: missed/)
    expect(oldMissed).not.toHaveAttribute('aria-haspopup')
    await user.click(oldMissed)
    expect(onEditDay).toHaveBeenCalledTimes(3)
  })

  it('without onEditDay, an older rated day does not open either', () => {
    renderOldRated()
    expect(day(/^Thursday, October 8, 2026/)).not.toHaveAttribute('aria-haspopup')
  })

  it('leaves today out: its own card asks, so it never opens the sheet', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderMap(onEditDay)
    const todayCell = day(/^Monday, December 7, 2026/)
    expect(todayCell).not.toHaveAttribute('aria-haspopup')
    expect(todayCell).not.toHaveAttribute('data-activate')
    await user.click(todayCell)
    act(() => todayCell.focus())
    await user.keyboard('{Enter}')
    expect(onEditDay).not.toHaveBeenCalled()
    // Yesterday, the day before today, still opens.
    expect(day(/^Sunday, December 6, 2026/)).toHaveAttribute('aria-haspopup', 'dialog')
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
    expect(day(/December 2, 2026/)).toHaveClass('size-3')
  })

  // WCAG 2.2 target size (2.5.8): a 12px square passes by the spacing exception
  // only when its centre is 24px from every neighbour's, so size-3 + gap-3.
  it('puts the 12px squares 24px apart in both directions', () => {
    renderMap()
    expect(grid()).toHaveClass('gap-3')
    for (const row of within(grid()).getAllByRole('row')) expect(row).toHaveClass('gap-3')
    expect(day(/December 2, 2026/)).toHaveClass('size-3')
    const scroller = grid().parentElement!
    expect(scroller.querySelector('[data-months]')).toHaveClass('gap-3')
    expect(scroller.parentElement!.querySelector('[data-weekdays]')).toHaveClass('gap-3')
  })

  it('has no axe violations, view-only or editable', async () => {
    const { container, unmount } = renderMap()
    expect(await axe(container)).toHaveNoViolations()
    unmount()
    const editable = renderMap(vi.fn())
    expect(await axe(editable.container)).toHaveNoViolations()
  })
})
