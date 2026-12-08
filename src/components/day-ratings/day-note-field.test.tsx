import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayRating } from '@/lib/day-rating'

const setRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
}))

import { DayNoteField, NOTE_SAVED, type DayNoteFieldProps } from './day-note-field'

const DATE = '2026-12-07'
const NOTE_LABEL = 'Note for today (optional)'

const onSaving = vi.fn()
const onSaved = vi.fn()

function field(overrides: Partial<DayNoteFieldProps> = {}): React.JSX.Element {
  return (
    <DayNoteField
      date={DATE}
      rating={4}
      note={null}
      subject="today"
      onSaving={onSaving}
      onSaved={onSaved}
      {...overrides}
    />
  )
}

function textbox(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: NOTE_LABEL })
}

function saveButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Save note' })
}

/** A save that stays in flight until `land` is called. */
function heldSave(): (result: unknown) => void {
  let land: (result: unknown) => void = () => undefined
  setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
  return (result) => land(result)
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: DATE, rating: 4 } })
  onSaving.mockReset()
  onSaved.mockReset()
})

describe('DayNoteField', () => {
  it('shows the saved note in a labelled field once the day has a rating', () => {
    render(field({ note: 'Slept well' }))
    expect(textbox()).toHaveValue('Slept well')
    expect(saveButton().className).toContain('min-h-11')
  })

  it('renders nothing for a day with no rating', () => {
    const { container } = render(field({ rating: null, note: 'Left over' }))
    expect(container).toBeEmptyDOMElement()
  })

  it('saves the text with the day’s rating and reports the start and the landing', async () => {
    const user = userEvent.setup()
    const land = heldSave()
    render(field())
    await user.type(textbox(), 'A long walk')
    await user.click(saveButton())
    expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 4, note: 'A long walk' })
    expect(onSaving).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
    expect(saveButton()).toBeDisabled()
    expect(saveButton()).toHaveAttribute('aria-busy', 'true')
    await act(async () => land({ data: { date: DATE, rating: 4 } }))
    expect(onSaved).toHaveBeenCalledWith(null)
    expect(saveButton()).toBeEnabled()
    expect(textbox()).toHaveValue('A long walk')
  })

  it('reports the server’s reason, a field error or a plain failure', async () => {
    const user = userEvent.setup()
    render(field())
    setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Too many requests')
    setRatingMock.mockResolvedValueOnce({ error: { fieldErrors: { note: ['Too long'] } } })
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Too long')
    setRatingMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Failed to save note')
    setRatingMock.mockRejectedValueOnce(new Error('offline'))
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Failed to save note')
  })

  it('waits while its host is writing the day: "Save note" is disabled', () => {
    render(field({ busy: true }))
    expect(saveButton()).toBeDisabled()
    expect(saveButton()).toHaveAttribute('aria-busy', 'true')
  })

  it('holds the server’s note while the host is writing, then takes it', () => {
    const { rerender } = render(field({ note: 'Old', busy: true }))
    rerender(field({ note: 'New', busy: true }))
    expect(textbox()).toHaveValue('Old')
    rerender(field({ note: 'New' }))
    expect(textbox()).toHaveValue('New')
  })

  it('empties the field when the host says the rating was cleared, and keeps it empty', async () => {
    const user = userEvent.setup()
    const { rerender } = render(field({ note: 'Gone soon' }))
    await user.type(textbox(), ' and more')
    rerender(field({ note: 'Gone soon', cleared: 1 }))
    expect(textbox()).toHaveValue('')
    // The server's echo of the removed note changes nothing typed since.
    await user.type(textbox(), 'Fresh')
    rerender(field({ note: null, cleared: 1 }))
    expect(textbox()).toHaveValue('Fresh')
  })

  describe('when it goes away', () => {
    it('saves unsaved text with the day’s rating', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field({ rating: 2 as DayRating }))
      await user.type(textbox(), 'Unsaved')
      unmount()
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 2, note: 'Unsaved' })
      expect(onSaved).not.toHaveBeenCalled()
    })

    it('writes nothing once the rating is gone, so a cleared day is not brought back', async () => {
      const user = userEvent.setup()
      const { rerender, unmount } = render(field())
      await user.type(textbox(), 'Typed')
      rerender(field({ rating: null }))
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    it('writes nothing after the host cleared the day', () => {
      const { rerender, unmount } = render(field({ note: 'Was here' }))
      rerender(field({ note: 'Was here', cleared: 1 }))
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })
  })

  it('exports the line its hosts announce after a save', () => {
    expect(NOTE_SAVED).toBe('Note saved.')
  })

  it('has no axe violations', async () => {
    const { container } = render(field({ note: 'Slept well' }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
