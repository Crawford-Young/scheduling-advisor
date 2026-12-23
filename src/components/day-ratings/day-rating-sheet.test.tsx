import * as React from 'react'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayRating } from '@/lib/day-rating'

const setRatingMock = vi.hoisted(() => vi.fn())
const readNoteMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  readDayNote: (input: unknown) => readNoteMock(input),
  clearDayRating: vi.fn(),
}))

import { DayRatingSheet } from './day-rating-sheet'

const DATE = '2026-12-05'

function Harness({
  date = DATE,
  rating = null,
  note = null,
  readOnly = false,
}: {
  readonly date?: string
  readonly rating?: DayRating | null
  readonly note?: string | null
  readonly readOnly?: boolean
}): React.JSX.Element {
  const [open, setOpen] = React.useState(true)
  const opener = React.useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={opener} type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <DayRatingSheet
        date={date}
        rating={rating}
        note={note}
        readOnly={readOnly}
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={opener}
      />
    </>
  )
}

function dialog(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Saturday, December 5, 2026' })
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: DATE, rating: 2 } })
  readNoteMock.mockReset().mockResolvedValue({ data: { note: null } })
})

describe('DayRatingSheet', () => {
  it('is a dialog named by the day, saying how saving works', () => {
    render(<Harness />)
    expect(dialog()).toHaveAccessibleDescription(
      'Tap a rating to save it. Ratings and notes stay private.',
    )
  })

  it('shows the day’s note beside its rating and saves an edit for that day', async () => {
    const user = userEvent.setup()
    render(<Harness rating={2} note="slept well" />)
    const field = within(dialog()).getByRole('textbox', { name: 'Note for this day (optional)' })
    expect(field).toHaveValue('slept well')
    await user.type(field, '!')
    await user.click(within(dialog()).getByRole('button', { name: 'Save note' }))
    expect(setRatingMock).toHaveBeenCalledWith({
      date: DATE,
      rating: 2,
      note: 'slept well!',
      expectedRating: 2,
    })
    expect(await within(dialog()).findByText('Note saved.')).toBeInTheDocument()
  })

  // The sheet saves a tap at once, so a first note needs no second step.
  it('offers "Save note" right after a first tap, and it carries the tapped rating', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    expect(within(dialog()).queryByRole('button', { name: 'Save note' })).toBeNull()
    await user.click(within(dialog()).getByRole('radio', { name: 'Rate this day 3 of 5' }))
    await user.type(
      within(dialog()).getByRole('textbox', { name: 'Note for this day (optional)' }),
      'first note',
    )
    await user.click(within(dialog()).getByRole('button', { name: 'Save note' }))
    expect(setRatingMock).toHaveBeenLastCalledWith({
      date: DATE,
      rating: 3,
      note: 'first note',
      expectedRating: 3,
    })
  })

  it.each([
    [
      'Done',
      (user: ReturnType<typeof userEvent.setup>) =>
        user.click(screen.getByRole('button', { name: 'Done' })),
    ],
    ['Escape', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
  ] as const)(
    'closing with %s saves an unsaved note instead of dropping it',
    async (_how, close) => {
      const user = userEvent.setup()
      render(<Harness rating={2} note="slept well" />)
      await user.type(
        within(dialog()).getByRole('textbox', { name: 'Note for this day (optional)' }),
        ' and walked',
      )
      expect(setRatingMock).not.toHaveBeenCalled()
      await close(user)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 2,
        note: 'slept well and walked',
        expectedRating: 2,
      })
    },
  )

  it('closing with the note untouched writes nothing', async () => {
    const user = userEvent.setup()
    render(<Harness rating={2} note="slept well" />)
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(setRatingMock).not.toHaveBeenCalled()
  })

  it('has no axe violations with a note', async () => {
    render(<Harness rating={2} note="slept well" />)
    expect(await axe(dialog())).toHaveNoViolations()
  })

  it('rates the day it was opened for, as "this day"', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const group = within(dialog()).getByRole('radiogroup', { name: 'How was this day?' })
    await user.click(within(group).getByRole('radio', { name: 'Rate this day 2 of 5' }))
    expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 2 })
    expect(await within(dialog()).findByText('Rating saved.')).toBeInTheDocument()
  })

  it('shows the day’s saved rating and offers to clear it', () => {
    render(<Harness rating={4} />)
    expect(within(dialog()).getByRole('radio', { name: 'Rate this day 4 of 5' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(dialog()).getByRole('button', { name: 'Clear rating' })).toBeInTheDocument()
  })

  it('closes with Done, a 44 px button, and with Escape, handing focus back', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const done = within(dialog()).getByRole('button', { name: 'Done' })
    expect(done).toHaveClass('min-h-11')
    await user.click(done)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(dialog()).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
  })

  it('leaves focus to Radix when there is nothing to hand it back to', async () => {
    const user = userEvent.setup()
    const nowhere = { current: null }
    function Unanchored(): React.JSX.Element {
      const [open, setOpen] = React.useState(true)
      return (
        <DayRatingSheet
          date={DATE}
          rating={null}
          note={null}
          open={open}
          onOpenChange={setOpen}
          returnFocusRef={nowhere}
        />
      )
    }
    render(<Unanchored />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('after a save drops the opener row, focus goes to the fallback, never <body>', async () => {
    const user = userEvent.setup()
    // The row that opened the sheet is gone once the day is rated, as in a
    // revalidated list; `rated` is what the rerender changes.
    function Detached({ rated }: { readonly rated: boolean }): React.JSX.Element {
      const [open, setOpen] = React.useState(true)
      const opener = React.useRef<HTMLButtonElement>(null)
      const fallback = React.useRef<HTMLButtonElement>(null)
      return (
        <>
          {!rated && (
            <button ref={opener} type="button">
              Row
            </button>
          )}
          <button ref={fallback} type="button">
            Fallback
          </button>
          <DayRatingSheet
            date={DATE}
            rating={rated ? 2 : null}
            note={null}
            open={open}
            onOpenChange={setOpen}
            returnFocusRef={opener}
            fallbackFocus={() => fallback.current}
          />
        </>
      )
    }
    const { rerender } = render(<Detached rated={false} />)
    await user.click(within(dialog()).getByRole('radio', { name: 'Rate this day 2 of 5' }))
    await within(dialog()).findByText('Rating saved.')
    rerender(<Detached rated />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(screen.getByRole('button', { name: 'Fallback' })).toHaveFocus()
  })

  it('with no live opener and no fallback target, leaves focus to Radix', async () => {
    const user = userEvent.setup()
    function Gone(): React.JSX.Element {
      const [open, setOpen] = React.useState(true)
      const detached = React.useRef(document.createElement('button'))
      return (
        <DayRatingSheet
          date={DATE}
          rating={null}
          note={null}
          open={open}
          onOpenChange={setOpen}
          returnFocusRef={detached}
          fallbackFocus={() => null}
        />
      )
    }
    render(<Gone />)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps focus inside while open', async () => {
    const user = userEvent.setup()
    render(<Harness rating={4} />)
    for (let step = 0; step < 4; step += 1) {
      await user.tab()
      expect(dialog()).toContainElement(document.activeElement as HTMLElement)
    }
  })

  it('starts fresh for another day: no "Rating saved." carried over', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Harness />)
    await user.click(within(dialog()).getByRole('radio', { name: 'Rate this day 2 of 5' }))
    await within(dialog()).findByText('Rating saved.')
    rerender(<Harness date="2026-12-04" />)
    const other = screen.getByRole('dialog', { name: 'Friday, December 4, 2026' })
    expect(within(other).queryByText('Rating saved.')).toBeNull()
  })

  // The dialog itself: Radix hides the page behind it, which happy-dom's axe
  // misreads; the browser sweep (day-ratings.spec.ts) covers the whole page.
  it('has no axe violations', async () => {
    render(<Harness rating={3} />)
    expect(await axe(dialog())).toHaveNoViolations()
  })
})

describe('DayRatingSheet, read-only (a day past the edit window)', () => {
  const NOTE = 'Slept badly.\nA long walk helped.'

  it('says the day can no longer be edited and shows its rating as text', async () => {
    render(<Harness rating={4} readOnly />)
    expect(dialog()).toHaveAccessibleDescription('This day can no longer be edited.')
    expect(within(dialog()).getByText('4 of 5, Good')).toBeInTheDocument()
    expect(await within(dialog()).findByText('No note for this day.')).toBeInTheDocument()
  })

  it('offers no control that edits: no rating choice, note field, save or clear', async () => {
    render(<Harness rating={4} readOnly />)
    await within(dialog()).findByText('No note for this day.')
    expect(within(dialog()).queryByRole('radiogroup')).toBeNull()
    expect(within(dialog()).queryByRole('radio')).toBeNull()
    expect(within(dialog()).queryByRole('textbox')).toBeNull()
    expect(within(dialog()).queryByRole('button', { name: 'Save note' })).toBeNull()
    expect(within(dialog()).queryByRole('button', { name: 'Clear rating' })).toBeNull()
  })

  it('asks for that day’s note alone, saying so while it loads, then shows it', async () => {
    let land: (result: unknown) => void = () => undefined
    readNoteMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    render(<Harness rating={4} readOnly />)
    expect(readNoteMock).toHaveBeenCalledTimes(1)
    expect(readNoteMock).toHaveBeenCalledWith({ date: DATE })
    const loading = within(dialog()).getByText('Loading note…')
    expect(loading.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite')
    // The words are for a screen reader; the eye gets lines in the note's shape.
    expect(loading).toHaveClass('sr-only')
    const bones = dialog().querySelectorAll('[data-testid="note-skeleton"] > *')
    expect(bones).toHaveLength(2)
    expect(await axe(dialog())).toHaveNoViolations()
    await act(async () => land({ data: { note: NOTE } }))
    expect(within(dialog()).queryByText('Loading note…')).toBeNull()
    expect(within(dialog()).queryByTestId('note-skeleton')).toBeNull()
    const shown = within(dialog()).getByText(/Slept badly\./)
    expect(shown.textContent).toBe(NOTE)
    // Line breaks the owner typed are kept, and a long word cannot widen the sheet.
    expect(shown).toHaveClass('whitespace-pre-wrap', 'break-words')
  })

  it('shows the note as text, never as markup', async () => {
    readNoteMock.mockResolvedValueOnce({
      data: { note: '<img src=x onerror=alert(1)> <b>bold</b>' },
    })
    render(<Harness rating={4} readOnly />)
    const shown = await within(dialog()).findByText(/<b>bold<\/b>/)
    expect(shown.querySelector('img, b')).toBeNull()
  })

  it('says so when the note cannot be loaded, refused or thrown', async () => {
    const user = userEvent.setup()
    readNoteMock.mockResolvedValueOnce({ error: 'Too many requests' })
    render(<Harness rating={4} readOnly />)
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Could not load the note. Close this and open the day again.',
    )
    await user.click(within(dialog()).getByRole('button', { name: 'Done' }))
    readNoteMock.mockRejectedValueOnce(new Error('offline'))
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('Could not load the note.')
  })

  it('reads the note again each time it opens, showing the fresh one', async () => {
    const user = userEvent.setup()
    readNoteMock.mockResolvedValueOnce({ data: { note: 'First read' } })
    render(<Harness rating={4} readOnly />)
    expect(await within(dialog()).findByText('First read')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    readNoteMock.mockResolvedValueOnce({ data: { note: 'Second read' } })
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(await within(dialog()).findByText('Second read')).toBeInTheDocument()
    expect(within(dialog()).queryByText('First read')).toBeNull()
    expect(readNoteMock).toHaveBeenCalledTimes(2)
  })

  it('ignores a note that lands after the sheet closed', async () => {
    const user = userEvent.setup()
    let land: (result: unknown) => void = () => undefined
    readNoteMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    render(<Harness rating={4} readOnly />)
    await user.keyboard('{Escape}')
    await act(async () => land({ data: { note: 'Late' } }))
    expect(screen.queryByText('Late')).toBeNull()
  })

  it('writes nothing, open or closed, and hands focus back', async () => {
    const user = userEvent.setup()
    readNoteMock.mockResolvedValueOnce({ data: { note: NOTE } })
    render(<Harness rating={4} readOnly />)
    await within(dialog()).findByText(/Slept badly\./)
    const done = within(dialog()).getByRole('button', { name: 'Done' })
    expect(done.className).toContain('min-h-11')
    await user.click(done)
    expect(setRatingMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
  })

  it('reads a day whose rating is gone as not rated', async () => {
    render(<Harness rating={null} readOnly />)
    expect(within(dialog()).getByText('Not rated')).toBeInTheDocument()
    await within(dialog()).findByText('No note for this day.')
  })

  it('has no axe violations in either theme, with a note or a failure', async () => {
    readNoteMock.mockResolvedValueOnce({ data: { note: NOTE } })
    const first = render(<Harness rating={4} readOnly />)
    await within(dialog()).findByText(/Slept badly\./)
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(dialog())).toHaveNoViolations()
    }
    first.unmount()
    readNoteMock.mockResolvedValueOnce({ error: 'Failed to load note' })
    render(<Harness rating={4} readOnly />)
    await within(dialog()).findByRole('alert')
    expect(await axe(dialog())).toHaveNoViolations()
  })
})
