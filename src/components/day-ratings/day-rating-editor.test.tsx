import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayRating } from '@/lib/day-rating'

const setRatingMock = vi.hoisted(() => vi.fn())
const clearRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  clearDayRating: (input: unknown) => clearRatingMock(input),
}))

import { DayRatingEditor } from './day-rating-editor'
import { NOTE_COUNT_SHOWN_FROM } from './day-note-field'
import { MAX_DAY_NOTE_LENGTH, NOTE_NUL_ERROR, STALE_DATE_ERROR } from '@/lib/day-rating'

const DATE = '2026-12-05'
const LABEL = 'How was this day?'

function renderEditor(
  rating: DayRating | null = null,
  note: string | null = null,
): ReturnType<typeof render> {
  return render(
    <DayRatingEditor date={DATE} rating={rating} note={note} label={LABEL} subject="this day" />,
  )
}

const NOTE_LABEL = 'Note for this day (optional)'

function noteField(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: NOTE_LABEL })
}

function saveNoteButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Save note' })
}

function radio(rating: number): HTMLElement {
  return within(screen.getByRole('radiogroup', { name: LABEL })).getByRole('radio', {
    name: `Rate this day ${rating} of 5`,
  })
}

function alertLine(): HTMLElement {
  return document.querySelector<HTMLElement>('[role="alert"]')!
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: DATE, rating: 4 } })
  clearRatingMock.mockReset().mockResolvedValue({ data: { date: DATE } })
})

describe('DayRatingEditor', () => {
  it('saves a tap at once for its date and says so politely', async () => {
    const user = userEvent.setup()
    renderEditor()
    await user.click(radio(4))
    expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 4 })
    expect(radio(4)).toHaveAttribute('aria-checked', 'true')
    const status = await screen.findByText('Rating saved.')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(alertLine()).toBeEmptyDOMElement()
  })

  it('shows the saved rating and clears it, saying so', async () => {
    const user = userEvent.setup()
    renderEditor(3)
    expect(radio(3)).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('button', { name: 'Clear rating' }))
    expect(clearRatingMock).toHaveBeenCalledWith({ date: DATE })
    expect(await screen.findByText('Rating cleared.')).toBeInTheDocument()
    expect(radio(3)).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
  })

  it('a new rating from the server wins over the last tap', async () => {
    const user = userEvent.setup()
    const { rerender } = renderEditor(null)
    await user.click(radio(4))
    await screen.findByText('Rating saved.')
    rerender(
      <DayRatingEditor date={DATE} rating={2} note={null} label={LABEL} subject="this day" />,
    )
    expect(radio(2)).toHaveAttribute('aria-checked', 'true')
  })

  function again(rating: DayRating | null, note: string | null = null): React.JSX.Element {
    return (
      <DayRatingEditor date={DATE} rating={rating} note={note} label={LABEL} subject="this day" />
    )
  }

  it('yields to a rating cleared elsewhere after its own save', async () => {
    const user = userEvent.setup()
    const { rerender } = renderEditor(null)
    await user.click(radio(3))
    await screen.findByText('Rating saved.')
    rerender(again(3)) // its own save, revalidated
    expect(screen.getByText('Rating saved.')).toBeInTheDocument()
    expect(radio(3)).toHaveAttribute('aria-checked', 'true')
    rerender(again(null)) // cleared in the heatmap sheet
    expect(radio(3)).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByText('Rating saved.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
  })

  it('yields to a rating changed elsewhere, dropping its status', async () => {
    const user = userEvent.setup()
    const { rerender } = renderEditor(null)
    await user.click(radio(3))
    await screen.findByText('Rating saved.')
    rerender(again(3))
    rerender(again(5))
    expect(radio(5)).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Rating saved.')).toBeNull()
  })

  it('keeps its own save status when the revalidated prop equals the saved value', async () => {
    const user = userEvent.setup()
    const { rerender } = renderEditor(2)
    await user.click(radio(4))
    await screen.findByText('Rating saved.')
    rerender(again(4))
    expect(screen.getByText('Rating saved.')).toBeInTheDocument()
    expect(radio(4)).toHaveAttribute('aria-checked', 'true')
  })

  it('does not reset while a save is in flight, then yields once it lands', async () => {
    const user = userEvent.setup()
    let resolveSave: (value: unknown) => void = () => undefined
    setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
    const { rerender } = renderEditor(null)
    await user.click(radio(4))
    rerender(again(2)) // an outside change mid-flight
    expect(radio(4)).toHaveAttribute('aria-checked', 'true')
    await act(async () => resolveSave({ data: { date: DATE, rating: 4 } }))
    expect(radio(2)).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Rating saved.')).toBeNull()
  })

  it('holds one write at a time, marking the group busy', async () => {
    const user = userEvent.setup()
    let resolveSave: (value: unknown) => void = () => undefined
    setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
    renderEditor()
    await user.click(radio(4))
    expect(screen.getByRole('radiogroup', { name: LABEL })).toHaveAttribute('aria-busy', 'true')
    await user.click(radio(2))
    expect(setRatingMock).toHaveBeenCalledTimes(1)
    await act(async () => resolveSave({ data: { date: DATE, rating: 4 } }))
    expect(screen.getByRole('radiogroup', { name: LABEL })).toHaveAttribute('aria-busy', 'false')
  })

  it('puts the previous rating back and shows the server’s error', async () => {
    const user = userEvent.setup()
    setRatingMock.mockResolvedValueOnce({ error: STALE_DATE_ERROR })
    renderEditor(3)
    await user.click(radio(5))
    expect(await screen.findByText(STALE_DATE_ERROR)).toBeInTheDocument()
    expect(radio(3)).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Rating saved.')).toBeNull()
  })

  it('reads a validation error or a thrown request as a plain failure', async () => {
    const user = userEvent.setup()
    setRatingMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    clearRatingMock.mockRejectedValueOnce(new Error('offline'))
    renderEditor(3)
    await user.click(radio(5))
    expect(await within(alertLine()).findByText('Failed to save rating')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear rating' }))
    expect(await within(alertLine()).findByText('Failed to clear rating')).toBeInTheDocument()
    expect(radio(3)).toHaveAttribute('aria-checked', 'true')
  })

  it('announces the same error twice as a new message', async () => {
    const user = userEvent.setup()
    setRatingMock.mockResolvedValue({ error: 'Too many requests' })
    renderEditor()
    await user.click(radio(5))
    const first = await within(alertLine()).findByText('Too many requests')
    await user.click(radio(4))
    expect(setRatingMock).toHaveBeenCalledTimes(2)
    await vi.waitFor(() =>
      expect(within(alertLine()).getByText('Too many requests')).not.toBe(first),
    )
    expect(first).not.toBeInTheDocument()
  })

  describe('the day note', () => {
    it('offers no note field until the day has a rating', async () => {
      const user = userEvent.setup()
      renderEditor()
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull()
      await user.click(radio(4))
      expect(noteField()).toHaveValue('')
    })

    it('shows the saved note in a labelled, capped, described field', () => {
      renderEditor(3, 'slept well')
      const field = noteField()
      expect(field).toHaveValue('slept well')
      expect(field).toHaveAttribute('maxlength', String(MAX_DAY_NOTE_LENGTH))
      expect(field).toHaveAccessibleDescription(
        'Only you can see it. Clearing the rating removes the note.',
      )
    })

    it('saves the note with the day’s rating and says so politely', async () => {
      const user = userEvent.setup()
      renderEditor(3)
      await user.type(noteField(), 'long walk')
      expect(setRatingMock).not.toHaveBeenCalled()
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 3,
        note: 'long walk',
        expectedRating: 3,
      })
      const status = await screen.findByText('Note saved.')
      expect(status).toHaveAttribute('aria-live', 'polite')
      expect(radio(3)).toHaveAttribute('aria-checked', 'true')
    })

    it('drops "Note saved." once the text is edited again, but not "Rating saved."', async () => {
      const user = userEvent.setup()
      renderEditor(3)
      await user.type(noteField(), 'long walk')
      await user.click(saveNoteButton())
      await screen.findByText('Note saved.')
      await user.type(noteField(), '!')
      expect(screen.queryByText('Note saved.')).toBeNull()
      await user.click(radio(4))
      await screen.findByText('Rating saved.')
      await user.type(noteField(), '?')
      expect(screen.getByText('Rating saved.')).toBeInTheDocument()
    })

    it('a rating tap sends no note field, so the saved note is left alone', async () => {
      const user = userEvent.setup()
      renderEditor(3, 'slept well')
      await user.type(noteField(), ' and more')
      await user.click(radio(5))
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 5 })
      await screen.findByText('Rating saved.')
      expect(noteField()).toHaveValue('slept well and more')
    })

    it('saves with the rating just tapped, before the server echoes it', async () => {
      const user = userEvent.setup()
      renderEditor()
      await user.click(radio(4))
      await screen.findByText('Rating saved.')
      await user.type(noteField(), 'x')
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 4,
        note: 'x',
        expectedRating: 4,
      })
    })

    it('"Save note" writes nothing for the saved text, and says so in the alert', async () => {
      const user = userEvent.setup()
      renderEditor(3, 'slept well')
      await user.click(saveNoteButton())
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(within(alertLine()).getByText('Nothing new to save.')).toBeInTheDocument()
      expect(saveNoteButton()).toHaveAttribute('aria-disabled', 'false')
    })

    it('saving an emptied field clears the note', async () => {
      const user = userEvent.setup()
      renderEditor(3, 'slept well')
      await user.clear(noteField())
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 3,
        note: '',
        expectedRating: 3,
      })
      expect(await screen.findByText('Note saved.')).toBeInTheDocument()
    })

    it('keeps the text and shows the error when the save fails', async () => {
      const user = userEvent.setup()
      setRatingMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
      renderEditor(3)
      await user.type(noteField(), 'long walk')
      await user.click(saveNoteButton())
      expect(await within(alertLine()).findByText('Failed to save note')).toBeInTheDocument()
      expect(noteField()).toHaveValue('long walk')
      expect(screen.queryByText('Note saved.')).toBeNull()
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      await user.click(saveNoteButton())
      expect(await within(alertLine()).findByText('Too many requests')).toBeInTheDocument()
    })

    it('holds one write at a time across the rating and the note', async () => {
      const user = userEvent.setup()
      let resolveSave: (value: unknown) => void = () => undefined
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
      renderEditor(3, 'slept well')
      await user.type(noteField(), '!')
      await user.click(saveNoteButton())
      expect(saveNoteButton()).toHaveAttribute('aria-busy', 'true')
      // Marked unavailable, not only busy, and still focusable.
      expect(saveNoteButton()).toHaveAttribute('aria-disabled', 'true')
      expect(saveNoteButton()).not.toHaveAttribute('disabled')
      await user.click(radio(5))
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => resolveSave({ data: { date: DATE, rating: 3 } }))
      expect(saveNoteButton()).toHaveAttribute('aria-busy', 'false')
      expect(saveNoteButton()).toHaveAttribute('aria-disabled', 'false')
    })

    it('holds "Save note" while a rating write is in flight too', async () => {
      const user = userEvent.setup()
      let resolveSave: (value: unknown) => void = () => undefined
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
      renderEditor(3)
      await user.click(radio(5))
      expect(saveNoteButton()).toHaveAttribute('aria-disabled', 'true')
      expect(saveNoteButton()).not.toHaveAttribute('disabled')
      await user.click(saveNoteButton())
      expect(saveNoteButton()).toHaveFocus()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => resolveSave({ data: { date: DATE, rating: 5 } }))
      expect(saveNoteButton()).toHaveAttribute('aria-disabled', 'false')
    })

    it('shows the server’s own reason for a refused note', async () => {
      const user = userEvent.setup()
      setRatingMock.mockResolvedValueOnce({ error: 'Failed to save note' })
      renderEditor(3)
      await user.type(noteField(), 'long walk')
      await user.click(saveNoteButton())
      expect(await within(alertLine()).findByText('Failed to save note')).toBeInTheDocument()
      expect(within(alertLine()).queryByText('Failed to save rating')).toBeNull()
      setRatingMock.mockResolvedValueOnce({
        error: { formErrors: [], fieldErrors: { note: ['A note cannot hold that character'] } },
      })
      await user.click(saveNoteButton())
      expect(
        await within(alertLine()).findByText('A note cannot hold that character'),
      ).toBeInTheDocument()
    })

    it('sends text the schema refuses, so the server’s reason is shown, and never re-sends it', async () => {
      const user = userEvent.setup()
      setRatingMock.mockResolvedValueOnce({
        error: { formErrors: [], fieldErrors: { note: [NOTE_NUL_ERROR] } },
      })
      const { unmount } = renderEditor(3)
      await user.click(noteField())
      await user.paste('bad\u0000text')
      await user.click(saveNoteButton())
      expect(await within(alertLine()).findByText(NOTE_NUL_ERROR)).toBeInTheDocument()
      unmount()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
    })

    describe('the characters left', () => {
      function countLine(): HTMLElement {
        return document.querySelector<HTMLElement>('[data-note-count]')!
      }

      it('stays quiet until the note nears the cap', async () => {
        const user = userEvent.setup()
        renderEditor(3, 'a'.repeat(MAX_DAY_NOTE_LENGTH - NOTE_COUNT_SHOWN_FROM - 1))
        expect(countLine()).toBeEmptyDOMElement()
        // Not a live region: a pause in typing announces it (DayNoteField's own tests).
        expect(countLine()).not.toHaveAttribute('aria-live')
        await user.type(noteField(), 'b')
        expect(countLine()).toHaveTextContent(`${NOTE_COUNT_SHOWN_FROM} characters left`)
      })

      it('counts down to the cap, in the singular for one', async () => {
        const user = userEvent.setup()
        renderEditor(3, 'a'.repeat(MAX_DAY_NOTE_LENGTH - 2))
        expect(countLine()).toHaveTextContent('2 characters left')
        await user.type(noteField(), 'b')
        expect(countLine()).toHaveTextContent(/^1 character left$/)
        await user.type(noteField(), 'b')
        expect(countLine()).toHaveTextContent('0 characters left')
      })

      // The save trims the text, so outer spaces take none of the room.
      it('counts the text as it will be saved, without outer spaces', async () => {
        const user = userEvent.setup()
        renderEditor(3, 'a'.repeat(MAX_DAY_NOTE_LENGTH - 2))
        await user.type(noteField(), ' ')
        expect(countLine()).toHaveTextContent('2 characters left')
        expect(noteField()).toHaveAccessibleDescription(
          'Only you can see it. Clearing the rating removes the note. 2 characters left',
        )
      })
    })

    describe('an unsaved note when the editor goes away', () => {
      it('is saved with the day’s rating, so closing never loses it', async () => {
        const user = userEvent.setup()
        const { unmount } = renderEditor(3, 'slept well')
        await user.type(noteField(), ' and walked')
        expect(setRatingMock).not.toHaveBeenCalled()
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: 3,
          note: 'slept well and walked',
          expectedRating: 3,
          noteFrom: 'slept well',
        })
      })

      it('saves an emptied field too (the note was removed on purpose)', async () => {
        const user = userEvent.setup()
        const { unmount } = renderEditor(3, 'slept well')
        await user.clear(noteField())
        unmount()
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: 3,
          note: '',
          expectedRating: 3,
          noteFrom: 'slept well',
        })
      })

      it('writes nothing when the text is the saved note, give or take outer spaces', async () => {
        const user = userEvent.setup()
        const { unmount } = renderEditor(3, 'slept well')
        await user.type(noteField(), '  ')
        unmount()
        const untouched = renderEditor(3)
        untouched.unmount()
        const unrated = renderEditor()
        unrated.unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('writes nothing more once "Save note" has saved that text', async () => {
        const user = userEvent.setup()
        const { unmount } = renderEditor(3)
        await user.type(noteField(), 'long walk')
        await user.click(saveNoteButton())
        await screen.findByText('Note saved.')
        // Still the old prop: the revalidated note has not arrived yet.
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
      })

      it('writes nothing more while that same text is being saved', async () => {
        const user = userEvent.setup()
        setRatingMock.mockImplementationOnce(() => new Promise(() => undefined))
        const { unmount } = renderEditor(3)
        await user.type(noteField(), 'long walk')
        await user.click(saveNoteButton())
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
      })

      it('saves what was typed after a save started', async () => {
        const user = userEvent.setup()
        setRatingMock.mockImplementationOnce(() => new Promise(() => undefined))
        const { unmount } = renderEditor(3)
        await user.type(noteField(), 'long walk')
        await user.click(saveNoteButton())
        await user.type(noteField(), ' home')
        unmount()
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: 3,
          note: 'long walk home',
          expectedRating: 3,
          noteFrom: null,
          noteSent: 'long walk',
        })
      })

      it('saves again after a failed save, and a thrown request is not an unhandled error', async () => {
        const user = userEvent.setup()
        setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
        const { unmount } = renderEditor(3)
        await user.type(noteField(), 'long walk')
        await user.click(saveNoteButton())
        await within(alertLine()).findByText('Too many requests')
        setRatingMock.mockRejectedValueOnce(new Error('offline'))
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        await Promise.resolve()
      })

      it('never sends text the server would refuse, or a note for a cleared rating', async () => {
        const user = userEvent.setup()
        const refused = renderEditor(3)
        await user.click(noteField())
        await user.paste('bad\u0000text')
        refused.unmount()
        const cleared = renderEditor(3, 'slept well')
        await user.type(noteField(), '!')
        await user.click(screen.getByRole('button', { name: 'Clear rating' }))
        await screen.findByText('Rating cleared.')
        cleared.unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      // The shown rating is the tap: until the server took it, the note waits.
      it('waits for a tap in flight, then saves with the rating the server holds', async () => {
        const user = userEvent.setup()
        let land: (value: unknown) => void = () => undefined
        setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
        const refused = renderEditor(3)
        await user.click(radio(5))
        await user.type(noteField(), 'long walk')
        refused.unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        await act(async () => land({ error: 'Too many requests' }))
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: 3,
          note: 'long walk',
          expectedRating: 3,
          noteFrom: null,
        })
        setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
        const took = renderEditor(3)
        await user.click(radio(5))
        await user.type(noteField(), 'home')
        took.unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(3)
        await act(async () => land({ data: { date: DATE, rating: 5 } }))
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: 5,
          note: 'home',
          expectedRating: 5,
          noteFrom: null,
        })
      })

      // The sheet reopened on the same day before its tap landed: it still shows
      // the old rating, and a "Save note" sent with it would land last.
      it('"Save note" on a reopened day waits for a tap still in flight, and keeps its rating', async () => {
        const user = userEvent.setup()
        let land: (value: unknown) => void = () => undefined
        setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
        try {
          const first = renderEditor(3)
          await user.click(radio(5))
          first.unmount()
          renderEditor(3)
          await user.type(noteField(), 'Newer')
          await user.click(saveNoteButton())
          expect(setRatingMock).toHaveBeenCalledTimes(1)
        } finally {
          // Lands even when an assertion above failed, so no tap stays in flight for the next test.
          await act(async () => land({ data: { date: DATE, rating: 5 } }))
        }
        expect(setRatingMock.mock.calls).toEqual([
          [{ date: DATE, rating: 5 }],
          [{ date: DATE, rating: 5, note: 'Newer', expectedRating: 5 }],
        ])
      })

      it('keeps what is being typed when its own saved note comes back from the server', async () => {
        const user = userEvent.setup()
        const { rerender, unmount } = renderEditor(3)
        await user.type(noteField(), 'long walk')
        await user.click(saveNoteButton())
        await screen.findByText('Note saved.')
        await user.type(noteField(), ' home')
        rerender(again(3, 'long walk')) // its own save, revalidated
        expect(noteField()).toHaveValue('long walk home')
        unmount()
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: 3,
          note: 'long walk home',
          expectedRating: 3,
          noteFrom: 'long walk',
        })
      })
    })

    it('takes the server’s note when it changes, and keeps what is typed', async () => {
      const user = userEvent.setup()
      const { rerender } = renderEditor(3, 'slept well')
      rerender(again(3, 'edited elsewhere'))
      expect(noteField()).toHaveValue('edited elsewhere')
      rerender(again(3, null))
      expect(noteField()).toHaveValue('')
      await user.type(noteField(), 'mine')
      rerender(again(3, null)) // a refresh with the same note
      expect(noteField()).toHaveValue('mine')
      rerender(again(3, 'edited again'))
      expect(noteField()).toHaveValue('mine')
    })

    it('clearing the rating drops the field and its text', async () => {
      const user = userEvent.setup()
      renderEditor(3, 'slept well')
      await user.click(screen.getByRole('button', { name: 'Clear rating' }))
      await screen.findByText('Rating cleared.')
      expect(screen.queryByRole('textbox')).toBeNull()
      await user.click(radio(2))
      expect(noteField()).toHaveValue('')
    })

    it('has no axe violations with a note', async () => {
      const { container } = renderEditor(4, 'slept well')
      expect(await axe(container)).toHaveNoViolations()
    })
  })

  it('has no axe violations, unrated or rated', async () => {
    const { container, unmount } = renderEditor()
    expect(await axe(container)).toHaveNoViolations()
    unmount()
    const rated = renderEditor(4)
    expect(await axe(rated.container)).toHaveNoViolations()
  })
})
