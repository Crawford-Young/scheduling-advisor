import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi } from 'vitest'
import { buildYearHeatmap } from '@/lib/day-rating-views'
import { EarlierDays } from './earlier-days'

const TODAY = '2026-12-07'

function renderList(
  onEditDay: (date: string, opener: HTMLElement) => void = vi.fn(),
): ReturnType<typeof render> {
  return render(
    <EarlierDays
      heatmap={buildYearHeatmap(TODAY, [{ date: '2026-12-05', rating: 3 }])}
      onEditDay={onEditDay}
    />,
  )
}

describe('EarlierDays', () => {
  it('is a labelled list of every day, rated or missed, newest first, each a 44 px button', () => {
    renderList()
    const section = screen.getByRole('region', { name: 'Rate or change an earlier day' })
    expect(section).toHaveTextContent('Yesterday and the 29 days before it, newest first.')
    const items = within(within(section).getByRole('list')).getAllByRole('listitem')
    // 30 days back, less today and yesterday (unrated: its own card asks).
    expect(items).toHaveLength(29)
    const first = within(items[0]!).getByRole('button', {
      name: 'Saturday, December 5, 2026: 3 of 5, Okay',
    })
    expect(first).toHaveClass('min-h-11')
    expect(first).toHaveAttribute('aria-haspopup', 'dialog')
    expect(within(items[1]!).getByRole('button')).toHaveAccessibleName(
      'Friday, December 4, 2026: missed',
    )
    expect(screen.queryByRole('button', { name: /December 6, 2026/ })).toBeNull()
  })

  it('lists yesterday as a normal row once it is rated', () => {
    render(
      <EarlierDays
        heatmap={buildYearHeatmap(TODAY, [{ date: '2026-12-06', rating: 5 }])}
        onEditDay={vi.fn()}
      />,
    )
    expect(screen.getAllByRole('button')[0]).toHaveAccessibleName(
      'Sunday, December 6, 2026: 5 of 5, Great',
    )
  })

  it('gives the heading a programmatic focus stop and each row its date', () => {
    renderList()
    expect(screen.getByRole('heading', { name: 'Rate or change an earlier day' })).toHaveAttribute(
      'tabindex',
      '-1',
    )
    expect(screen.getAllByRole('button')[0]).toHaveAttribute('data-earlier-row', '2026-12-05')
  })

  it('opens the day with the activated button as the focus opener', async () => {
    const user = userEvent.setup()
    const onEditDay = vi.fn()
    renderList(onEditDay)
    const button = screen.getByRole('button', { name: /^Friday, December 4, 2026/ })
    await user.click(button)
    expect(onEditDay).toHaveBeenCalledWith('2026-12-04', button)
    button.focus()
    await user.keyboard('{Enter}')
    expect(onEditDay).toHaveBeenCalledTimes(2)
  })

  it('renders nothing when no day is left to rate', () => {
    const { container } = render(
      <EarlierDays heatmap={buildYearHeatmap(TODAY, [], TODAY)} onEditDay={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  // #280: an older rated day opens a read-only sheet; its heatmap square is
  // 12 px, so the day also gets a full-height row.
  describe('older rated days', () => {
    const OLDER = [
      { date: '2026-12-05', rating: 3 as const },
      { date: '2026-11-06', rating: 2 as const },
      { date: '2026-03-02', rating: 5 as const },
    ]

    function renderOlder(
      onEditDay: (date: string, opener: HTMLElement) => void = vi.fn(),
    ): ReturnType<typeof render> {
      return render(<EarlierDays heatmap={buildYearHeatmap(TODAY, OLDER)} onEditDay={onEditDay} />)
    }

    it('lists each rated day past the edit window, newest first, as a 44 px button', () => {
      renderOlder()
      const section = screen.getByRole('region', { name: 'Read an older day' })
      expect(section).toHaveTextContent('Rated days from before then, newest first.')
      const rows = within(within(section).getByRole('list')).getAllByRole('button')
      expect(rows.map((row) => row.getAttribute('aria-label') ?? row.textContent)).toEqual([
        'Friday, November 6, 2026: 2 of 5, Hard',
        'Monday, March 2, 2026: 5 of 5, Great',
      ])
      for (const row of rows) {
        expect(row).toHaveClass('min-h-11')
        expect(row).toHaveAttribute('aria-haspopup', 'dialog')
      }
      // The sheet's focus fallback finds the row by its date.
      expect(rows[0]).toHaveAttribute('data-earlier-row', '2026-11-06')
      // The edit list keeps its own days only.
      const edit = screen.getByRole('region', { name: 'Rate or change an earlier day' })
      expect(within(edit).queryByRole('button', { name: /November 6/ })).toBeNull()
    })

    it('opens the day with the activated row as the focus opener', async () => {
      const user = userEvent.setup()
      const onEditDay = vi.fn()
      renderOlder(onEditDay)
      const row = screen.getByRole('button', { name: /^Monday, March 2, 2026/ })
      await user.click(row)
      expect(onEditDay).toHaveBeenCalledWith('2026-03-02', row)
    })

    it('is absent with no rated day before the edit window', () => {
      renderList()
      expect(screen.queryByRole('region', { name: 'Read an older day' })).toBeNull()
    })

    it('has no axe violations', async () => {
      const { container } = renderOlder()
      expect(await axe(container)).toHaveNoViolations()
    })
  })

  it('has no axe violations', async () => {
    const { container } = renderList()
    expect(await axe(container)).toHaveNoViolations()
  })
})
