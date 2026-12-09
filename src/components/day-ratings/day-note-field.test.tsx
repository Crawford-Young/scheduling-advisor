import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayRating } from '@/lib/day-rating'

const setRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
}))

import {
  DayNoteField,
  NOTE_SAVED,
  type DayNoteFieldHandle,
  type DayNoteFieldProps,
} from './day-note-field'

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
    expect(saveButton()).toHaveAttribute('aria-busy', 'true')
    await act(async () => land({ data: { date: DATE, rating: 4 } }))
    expect(onSaved).toHaveBeenCalledWith(null)
    expect(saveButton()).toHaveAttribute('aria-busy', 'false')
    expect(textbox()).toHaveValue('A long walk')
  })

  // A natively disabled button drops its focus to <body>; aria-disabled keeps it.
  it('keeps "Save note" focusable while its save runs, and a second press writes nothing', async () => {
    const user = userEvent.setup()
    const land = heldSave()
    render(field())
    await user.type(textbox(), 'A long walk')
    await user.click(saveButton())
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    expect(saveButton()).not.toHaveAttribute('disabled')
    expect(saveButton()).toHaveFocus()
    await user.click(saveButton())
    await user.keyboard('{Enter}')
    expect(setRatingMock).toHaveBeenCalledTimes(1)
    expect(onSaving).toHaveBeenCalledTimes(1)
    await act(async () => land({ data: { date: DATE, rating: 4 } }))
    expect(saveButton()).toHaveAttribute('aria-disabled', 'false')
    expect(saveButton()).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(setRatingMock).toHaveBeenCalledTimes(2)
  })

  it('sends one write for two presses in the same tick', () => {
    heldSave()
    render(field())
    act(() => {
      saveButton().click()
      saveButton().click()
    })
    expect(setRatingMock).toHaveBeenCalledTimes(1)
    expect(onSaving).toHaveBeenCalledTimes(1)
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

  it('reports a plain failure for an error with nothing in it', async () => {
    const user = userEvent.setup()
    render(field())
    setRatingMock.mockResolvedValueOnce({ error: null })
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Failed to save note')
    setRatingMock.mockResolvedValueOnce({ error: undefined })
    await user.click(saveButton())
    expect(onSaved).toHaveBeenLastCalledWith('Failed to save note')
    expect(onSaved).toHaveBeenCalledTimes(2)
  })

  it('waits while its host is writing the day: "Save note" writes nothing and keeps focus', async () => {
    const user = userEvent.setup()
    render(field({ busy: true }))
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true')
    expect(saveButton()).not.toHaveAttribute('disabled')
    expect(saveButton()).toHaveAttribute('aria-busy', 'true')
    await user.click(saveButton())
    expect(saveButton()).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(setRatingMock).not.toHaveBeenCalled()
    expect(onSaving).not.toHaveBeenCalled()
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

  // A host with its own save (the Today card's "Save check-in") is told when
  // text is unsaved and sends it through the field, so there is one write path.
  describe('for a host that saves the day itself', () => {
    const onDirtyChange = vi.fn()

    function hosted(
      overrides: Partial<DayNoteFieldProps> = {},
    ): [React.JSX.Element, React.RefObject<DayNoteFieldHandle | null>] {
      const handle = React.createRef<DayNoteFieldHandle>()
      return [field({ ref: handle, onDirtyChange, ...overrides }), handle]
    }

    beforeEach(() => {
      onDirtyChange.mockReset()
    })

    it('says when the typed text differs from the saved note, and when it no longer does', async () => {
      const user = userEvent.setup()
      const [element] = hosted({ note: 'Saved' })
      render(element)
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
      await user.type(textbox(), '!')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
      await user.type(textbox(), '{Backspace}  ')
      // Surrounding spaces are trimmed away by the save, so they are not a change.
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    })

    it('counts text the schema refuses as unsaved, so the server’s reason can be shown', () => {
      const [element] = hosted()
      render(element)
      fireEvent.change(textbox(), { target: { value: 'bad\u0000text' } })
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    })

    it('has nothing unsaved while the day has no rating', async () => {
      const user = userEvent.setup()
      const [element] = hosted()
      const { rerender } = render(element)
      await user.type(textbox(), 'Typed')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
      rerender(hosted({ rating: null })[0])
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    })

    it('flushes the text with the rating the host is saving, once, and is clean after', async () => {
      const user = userEvent.setup()
      const [element, handle] = hosted()
      const { unmount } = render(element)
      await user.type(textbox(), 'Carried by the host')
      let failure: string | null = 'unset'
      await act(async () => {
        failure = await handle.current!.flush(5)
      })
      expect(failure).toBeNull()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 5,
        note: 'Carried by the host',
      })
      // The host announces its own save: the field's callbacks stay quiet.
      expect(onSaving).not.toHaveBeenCalled()
      expect(onSaved).not.toHaveBeenCalled()
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
      unmount()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
    })

    it('does not send the text again when it goes away mid-flush', async () => {
      const user = userEvent.setup()
      const land = heldSave()
      const [element, handle] = hosted()
      const { unmount } = render(element)
      await user.type(textbox(), 'In flight')
      let flushed: Promise<string | null> = Promise.resolve('unset')
      act(() => {
        flushed = handle.current!.flush(4)
      })
      unmount()
      land({ data: { date: DATE, rating: 4 } })
      expect(await flushed).toBeNull()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
    })

    it('hands a failed flush its reason and keeps the text unsaved', async () => {
      const user = userEvent.setup()
      const [element, handle] = hosted()
      render(element)
      await user.type(textbox(), 'Kept')
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      let failure: string | null = null
      await act(async () => {
        failure = await handle.current!.flush(4)
      })
      expect(failure).toBe('Too many requests')
      expect(textbox()).toHaveValue('Kept')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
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
