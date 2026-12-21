import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const setRatingMock = vi.hoisted(() => vi.fn())
const readNoteMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  readDayNote: (input: unknown) => readNoteMock(input),
  clearDayRating: vi.fn(),
}))

import { YourDays } from './your-days'

const TODAY = '2026-12-07'
const AXE_TIMEOUT_MS = 90_000
const AXE_ROWS_PER_COPY = 10
const RATINGS = [{ date: '2026-12-01', rating: 4 }] as const

function section(): HTMLElement {
  return screen.getByRole('region', { name: 'Your days' })
}

function keyItems(): (string | null)[] {
  const key = within(section()).getByRole('list', { name: 'Other squares' })
  return within(key)
    .getAllByRole('listitem')
    .map((li) => li.textContent)
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: '2026-12-02', rating: 2 } })
  readNoteMock.mockReset().mockResolvedValue({ data: { note: null } })
})

describe('YourDays', () => {
  it('without a birth year: the year heatmap alone, and where to add the year', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    expect(within(section()).getByRole('grid', { name: 'Your year of days' })).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('grid', { name: 'Your life in weeks' })).toBeNull()
    const link = within(section()).getByRole('link', { name: 'Settings' })
    expect(link).toHaveAttribute('href', '/settings?from=reflections#profile')
    expect(section()).toHaveTextContent(
      'Add your birth year in Settings to see your life in weeks.',
    )
  })

  it('carries the rating legend and a key to the missed and open days', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    expect(within(section()).getByRole('list', { name: 'Rating colours' })).toBeInTheDocument()
    expect(keyItems()).toEqual(['Missed', 'Not rated yet'])
    // The key paints its swatches the way the heatmap paints its squares.
    const [missed, open] = within(within(section()).getByRole('list', { name: 'Other squares' }))
      .getAllByRole('listitem')
      .map((li) => li.querySelector('span'))
    expect(missed).toHaveClass('bg-rating-none')
    expect(open).toHaveClass('border', 'border-muted-foreground')
    expect(open).not.toHaveClass('bg-rating-none')
  })

  it('asks about yesterday while it has no rating, and not once it has one', () => {
    const { unmount } = render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    expect(
      within(section()).getByRole('region', { name: 'Catch up on yesterday' }),
    ).toHaveTextContent('Sunday, December 6, 2026')
    unmount()
    render(
      <YourDays
        today={TODAY}
        birthYear={null}
        ratings={[...RATINGS, { date: '2026-12-06', rating: 3 }]}
      />,
    )
    expect(screen.queryByRole('region', { name: 'Catch up on yesterday' })).toBeNull()
  })

  it('opens a sheet for a tapped missed day, rates it, and gives focus back', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    const missed = screen.getByRole('gridcell', { name: 'Wednesday, December 2, 2026: missed' })
    await user.click(missed)
    const sheet = screen.getByRole('dialog', { name: 'Wednesday, December 2, 2026' })
    await user.click(within(sheet).getByRole('radio', { name: 'Rate this day 2 of 5' }))
    expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-02', rating: 2 })
    await within(sheet).findByText('Rating saved.')
    await user.click(within(sheet).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(missed).toHaveFocus()
  })

  it('shows a tapped day’s own note in its sheet, and no other day’s', async () => {
    const user = userEvent.setup()
    render(
      <YourDays
        today={TODAY}
        birthYear={null}
        ratings={[...RATINGS, { date: '2026-12-03', rating: 2 }]}
        notes={{ '2026-12-01': 'slept well' }}
      />,
    )
    const name = 'Note for this day (optional)'
    await user.click(screen.getByRole('gridcell', { name: /^Tuesday, December 1, 2026/ }))
    const sheet = screen.getByRole('dialog', { name: 'Tuesday, December 1, 2026' })
    expect(within(sheet).getByRole('textbox', { name })).toHaveValue('slept well')
    await user.click(within(sheet).getByRole('button', { name: 'Done' }))
    await user.click(screen.getByRole('gridcell', { name: /^Thursday, December 3, 2026/ }))
    const other = screen.getByRole('dialog', { name: 'Thursday, December 3, 2026' })
    expect(within(other).getByRole('textbox', { name })).toHaveValue('')
  })

  it('opens a missed day from the "Rate or change an earlier day" list and gives focus back', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    const list = screen.getByRole('region', { name: 'Rate or change an earlier day' })
    const row = within(list).getByRole('button', { name: 'Wednesday, December 2, 2026: missed' })
    await user.click(row)
    const sheet = screen.getByRole('dialog', { name: 'Wednesday, December 2, 2026' })
    await user.click(within(sheet).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row).toHaveFocus()
  })

  it('lists a rated day as a row that reopens its sheet to change it', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    const list = screen.getByRole('region', { name: 'Rate or change an earlier day' })
    // Yesterday is the card's while unrated; day 30 back is the list's last row.
    expect(within(list).queryByRole('button', { name: /December 6, 2026/ })).toBeNull()
    expect(within(list).getAllByRole('button').at(-1)).toHaveAccessibleName(
      'Saturday, November 7, 2026: missed',
    )
    await user.click(
      within(list).getByRole('button', { name: 'Tuesday, December 1, 2026: 4 of 5, Good' }),
    )
    const sheet = screen.getByRole('dialog', { name: 'Tuesday, December 1, 2026' })
    expect(within(sheet).getByRole('radio', { name: 'Rate this day 4 of 5' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('when a refresh removes the opener row, focus lands on the list heading, not <body>', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    await user.click(screen.getByRole('button', { name: 'Wednesday, December 2, 2026: missed' }))
    // The row's day falls before sign-up on the next render: the row is gone.
    rerender(<YourDays today={TODAY} birthYear={null} ratings={[]} joined="2026-12-04" />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(screen.getByRole('heading', { name: 'Rate or change an earlier day' })).toHaveFocus()
  })

  it("when the opener is gone but the same day is still listed, focus lands on that day's row", async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    const square = screen.getByRole('gridcell', { name: /^Wednesday, December 2, 2026/ })
    await user.click(square)
    // The opener has left the page as far as focus restore can tell (a revalidated
    // list dropped it): report it disconnected rather than ripping out a React node.
    Object.defineProperty(square, 'isConnected', { value: false, configurable: true })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Wednesday, December 2, 2026: missed' }),
    ).toHaveFocus()
  })

  it('without a list row or heading, focus falls to the heatmap tab stop', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    await user.click(screen.getByRole('gridcell', { name: /^Wednesday, December 2, 2026/ }))
    // Joined today: no day before it is shown, so the list and the opener cell are gone.
    rerender(<YourDays today={TODAY} birthYear={null} ratings={[]} joined={TODAY} />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toHaveAttribute('data-cell')
  })

  it('opens the sheet on a rated day with its rating chosen', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    await user.click(screen.getByRole('gridcell', { name: /^Tuesday, December 1, 2026/ }))
    const sheet = screen.getByRole('dialog', { name: 'Tuesday, December 1, 2026' })
    expect(within(sheet).getByRole('radio', { name: 'Rate this day 4 of 5' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })

  it('opens a rated day more than 30 back read-only, fetching its note on demand', async () => {
    const user = userEvent.setup()
    readNoteMock.mockResolvedValue({ data: { note: 'An old good day' } })
    render(
      <YourDays
        today={TODAY}
        birthYear={null}
        ratings={[{ date: '2026-10-08', rating: 5 }, ...RATINGS]}
        notes={{ '2026-12-01': 'A recent note' }}
      />,
    )
    // Nothing is read until the day is opened.
    expect(readNoteMock).not.toHaveBeenCalled()
    const cell = screen.getByRole('gridcell', { name: /^Thursday, October 8, 2026/ })
    await user.click(cell)
    const sheet = screen.getByRole('dialog', { name: 'Thursday, October 8, 2026' })
    expect(sheet).toHaveAccessibleDescription('This day can no longer be edited.')
    expect(readNoteMock).toHaveBeenCalledWith({ date: '2026-10-08' })
    expect(within(sheet).getByText('5 of 5, Great')).toBeInTheDocument()
    expect(await within(sheet).findByText('An old good day')).toBeInTheDocument()
    expect(within(sheet).queryByRole('radio')).toBeNull()
    expect(within(sheet).queryByRole('textbox')).toBeNull()
    await user.keyboard('{Escape}')
    expect(cell).toHaveFocus()
    expect(setRatingMock).not.toHaveBeenCalled()
  })

  it('reads an open day as read-only once it leaves the edit window under the open sheet', async () => {
    const user = userEvent.setup()
    readNoteMock.mockResolvedValue({ data: { note: 'Just out of reach' } })
    const props = { birthYear: null, ratings: [{ date: '2026-11-07', rating: 3 }] as const }
    const { rerender } = render(<YourDays today={TODAY} {...props} />)
    await user.click(screen.getByRole('gridcell', { name: /^Saturday, November 7, 2026/ }))
    const sheet = screen.getByRole('dialog', { name: 'Saturday, November 7, 2026' })
    expect(within(sheet).getByRole('radiogroup')).toBeInTheDocument()
    // The day turns over (a refresh brings the new today): day 31 back.
    rerender(<YourDays today="2026-12-08" {...props} />)
    const same = screen.getByRole('dialog', { name: 'Saturday, November 7, 2026' })
    expect(same).toHaveAccessibleDescription('This day can no longer be edited.')
    expect(within(same).queryByRole('radio')).toBeNull()
    expect(within(same).queryByRole('textbox')).toBeNull()
    expect(await within(same).findByText('Just out of reach')).toBeInTheDocument()
  })

  it('a day inside the window still opens the editor, with no on-demand read', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    await user.click(screen.getByRole('gridcell', { name: /^Tuesday, December 1, 2026/ }))
    const sheet = screen.getByRole('dialog', { name: 'Tuesday, December 1, 2026' })
    expect(within(sheet).getByRole('radiogroup')).toBeInTheDocument()
    expect(readNoteMock).not.toHaveBeenCalled()
  })

  it('leaves a day more than 30 back view-only: no sheet', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    await user.click(screen.getByRole('gridcell', { name: /^Friday, November 6, 2026/ }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reads a view-only missed square through "Look up a day" (#239)', async () => {
    const user = userEvent.setup()
    render(<YourDays today={TODAY} birthYear={null} ratings={RATINGS} />)
    const lookup = within(section()).getByRole('region', { name: 'Look up a day' })
    const field = within(lookup).getByLabelText('Day to look up')
    expect(field).toHaveAttribute('max', TODAY)
    await user.type(field, '2026-11-06')
    expect(within(lookup).getByRole('status')).toHaveTextContent('Friday, November 6, 2026: missed')
  })

  // #268: the page counts the local midnights it sees pass.
  describe('left open past midnight', () => {
    const MINUTE_MS = 60_000
    const LAST_EDITABLE = { date: '2026-11-07', rating: 3 } as const

    beforeEach(() => {
      // One minute before the browser's local midnight after TODAY.
      vi.useFakeTimers({ now: new Date(2026, 11, 7, 23, 59), shouldAdvanceTime: true })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('turns an open sheet for the day that left the edit window read-only', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      render(<YourDays today={TODAY} birthYear={null} ratings={[LAST_EDITABLE]} />)
      await user.click(screen.getByRole('gridcell', { name: /^Saturday, November 7, 2026/ }))
      const name = 'Saturday, November 7, 2026'
      expect(
        within(screen.getByRole('dialog', { name })).getByRole('radiogroup'),
      ).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(MINUTE_MS))
      const sheet = screen.getByRole('dialog', { name })
      expect(sheet).toHaveAccessibleDescription('This day can no longer be edited.')
      expect(within(sheet).queryByRole('radio')).toBeNull()
    })

    it('lists that day with the older days, to read, no longer to change', () => {
      render(<YourDays today={TODAY} birthYear={null} ratings={[LAST_EDITABLE]} />)
      const row = { name: 'Saturday, November 7, 2026: 3 of 5, Okay' }
      const earlier = (): HTMLElement =>
        screen.getByRole('region', { name: 'Rate or change an earlier day' })
      expect(within(earlier()).getByRole('button', row)).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(MINUTE_MS))
      expect(within(earlier()).queryByRole('button', row)).toBeNull()
      const older = screen.getByRole('region', { name: 'Read an older day' })
      expect(within(older).getByRole('button', row)).toBeInTheDocument()
    })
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
    expect(keyItems()).toEqual(['Not rated', 'Ahead'])
    // The key paints its swatches the way the grid paints its squares.
    const [notRated, ahead] = within(within(section()).getByRole('list', { name: 'Other squares' }))
      .getAllByRole('listitem')
      .map((li) => li.querySelector('span'))
    expect(notRated).toHaveClass('bg-rating-none')
    expect(ahead).toHaveClass('border', 'border-muted-foreground')
    expect(ahead).not.toHaveClass('bg-rating-none')
  })

  it('draws no square for a day before sign-up, so it never reads as missed', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={[]} joined="2026-12-02" />)
    expect(screen.queryByRole('gridcell', { name: /^Tuesday, December 1, 2026/ })).toBeNull()
    expect(
      screen.getByRole('gridcell', { name: 'Wednesday, December 2, 2026: missed' }),
    ).toBeInTheDocument()
  })

  it('does not ask about yesterday for someone who signed up today', () => {
    render(<YourDays today={TODAY} birthYear={null} ratings={[]} joined={TODAY} />)
    expect(screen.queryByRole('region', { name: 'Catch up on yesterday' })).toBeNull()
    expect(screen.getAllByRole('gridcell', { name: /: / })).toHaveLength(1)
  })

  it('gives each tab a 44 px target', () => {
    render(<YourDays today={TODAY} birthYear={1990} ratings={RATINGS} />)
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveClass('min-h-11')
  })

  // ~3,800 cells in the life view. axe's cost in happy-dom grows with the square of the cell
  // count (#810), so the life view is checked as copies of the section that each keep a few of
  // the life grid's rows; together the copies cover every row, with the tabs around them.
  it('has no axe violations in either view', { timeout: AXE_TIMEOUT_MS }, async () => {
    const user = userEvent.setup()
    const { container, unmount } = render(
      <YourDays today={TODAY} birthYear={1990} ratings={RATINGS} />,
    )
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('tab', { name: 'Life in weeks' }))
    const lifeRows = (root: HTMLElement): HTMLElement[] =>
      Array.from(
        root
          .querySelector('[aria-label="Your life in weeks"]')!
          .querySelectorAll<HTMLElement>('[role="row"]'),
      )
    const copies: HTMLElement[] = []
    for (let first = 0; first < lifeRows(container).length; first += AXE_ROWS_PER_COPY) {
      const copy = container.cloneNode(true) as HTMLElement
      lifeRows(copy).forEach((row, index) => {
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
