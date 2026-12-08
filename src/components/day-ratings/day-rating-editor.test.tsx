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
import { MAX_DAY_NOTE_LENGTH, STALE_DATE_ERROR } from '@/lib/day-rating'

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
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 3, note: 'long walk' })
      const status = await screen.findByText('Note saved.')
      expect(status).toHaveAttribute('aria-live', 'polite')
      expect(radio(3)).toHaveAttribute('aria-checked', 'true')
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
      expect(setRatingMock).toHaveBeenLastCalledWith({ date: DATE, rating: 4, note: 'x' })
    })

    it('saving an emptied field clears the note', async () => {
      const user = userEvent.setup()
      renderEditor(3, 'slept well')
      await user.clear(noteField())
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 3, note: '' })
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
      await user.click(saveNoteButton())
      expect(saveNoteButton()).toHaveAttribute('aria-busy', 'true')
      await user.click(radio(5))
      await user.click(saveNoteButton())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => resolveSave({ data: { date: DATE, rating: 3 } }))
      expect(saveNoteButton()).toHaveAttribute('aria-busy', 'false')
    })

    it('takes the server’s note when it changes, and keeps typing when it does not', async () => {
      const user = userEvent.setup()
      const { rerender } = renderEditor(3, 'slept well')
      await user.type(noteField(), '!')
      rerender(again(3, 'slept well')) // a refresh with the same note
      expect(noteField()).toHaveValue('slept well!')
      rerender(again(3, 'edited elsewhere'))
      expect(noteField()).toHaveValue('edited elsewhere')
      rerender(again(3, null))
      expect(noteField()).toHaveValue('')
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
