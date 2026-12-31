import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_DAY_NOTE_LENGTH, NOTE_SAVE_FAILED, type DayRating } from '@/lib/day-rating'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const setRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
}))
const toastErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (message: string) => toastErrorMock(message) },
}))

import {
  DayNoteField,
  NOTE_SAVED,
  NOTE_COUNT_PAUSE_MS,
  NOTE_DAY_CLEARED,
  NOTE_UNCHANGED,
  trackDayWrite,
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

/** Lets every promise chained on a landed write run. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

// Every write `held` or `heldSave` makes lands by the end of its test, even one
// whose assertion failed, so no write of the day stays in flight for the tests after it.
const landers: ((failure: string | null) => void)[] = []
afterEach(async () => {
  if (landers.length === 0) return
  for (const land of landers.splice(0)) land(null)
  await settle()
})

/** A save that stays in flight until `land` is called. */
function heldSave(): (result: unknown) => void {
  let land: (result: unknown) => void = () => undefined
  setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
  landers.push(() => land(null))
  return (result) => land(result)
}

/** A rating write a host carries, in flight until the returned `land` is called. */
function held(): [Promise<string | null>, (failure: string | null) => void] {
  let land: (failure: string | null) => void = () => undefined
  const write = new Promise<string | null>((resolve) => (land = resolve))
  landers.push((failure) => land(failure))
  return [write, (failure) => land(failure)]
}

beforeEach(() => {
  setRatingMock.mockReset().mockResolvedValue({ data: { date: DATE, rating: 4 } })
  onSaving.mockReset()
  onSaved.mockReset()
  toastErrorMock.mockReset()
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
    expect(setRatingMock).toHaveBeenCalledWith({
      date: DATE,
      rating: 4,
      note: 'A long walk',
      expectedRating: 4,
    })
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
    // Live again: the press is answered, and the saved text is not sent twice.
    expect(onSaved).toHaveBeenLastCalledWith(NOTE_UNCHANGED)
    expect(setRatingMock).toHaveBeenCalledTimes(1)
  })

  it('tells its host of every edit, so a "Note saved." line can go', async () => {
    const user = userEvent.setup()
    const onEdited = vi.fn()
    render(field({ onEdited }))
    expect(onEdited).not.toHaveBeenCalled()
    await user.type(textbox(), 'Ab')
    expect(onEdited).toHaveBeenCalledTimes(2)
  })

  it('writes nothing when the text is the saved note, and says so', async () => {
    const user = userEvent.setup()
    render(field({ note: 'Slept well' }))
    await user.click(saveButton())
    await user.type(textbox(), '  ')
    await user.click(saveButton())
    expect(setRatingMock).not.toHaveBeenCalled()
    expect(onSaving).not.toHaveBeenCalled()
    expect(onSaved).toHaveBeenCalledTimes(2)
    expect(onSaved).toHaveBeenLastCalledWith(NOTE_UNCHANGED)
    expect(NOTE_UNCHANGED).toBe('Nothing new to save.')
  })

  it('sends one write for two presses in the same tick', () => {
    heldSave()
    render(field())
    fireEvent.change(textbox(), { target: { value: 'Typed' } })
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
    await user.type(textbox(), 'Typed')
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
    await user.type(textbox(), 'Typed')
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

  describe('a note stored elsewhere', () => {
    const type = (value: string): void => {
      fireEvent.change(textbox(), { target: { value } })
    }

    it.each([
      ['never touched', () => undefined],
      ['typed and put back', () => (type('Mine'), type('Old'))],
      ['with only a space added', () => type('Old ')],
    ])('shows in a field %s', (_name, edit) => {
      const { rerender } = render(field({ note: 'Old' }))
      edit()
      rerender(field({ note: 'Theirs' }))
      expect(textbox()).toHaveValue('Theirs')
    })

    it.each([
      ['while typing', {}],
      ['while the host writes', { busy: true }],
    ])('never replaces typed text, which stays unsaved: %s', (_name, over) => {
      const onDirtyChange = vi.fn()
      const { rerender, unmount } = render(field({ note: 'Old', onDirtyChange, ...over }))
      type('Mine')
      rerender(field({ note: 'Theirs', onDirtyChange, ...over }))
      rerender(field({ note: 'Theirs', onDirtyChange }))
      expect(textbox()).toHaveValue('Mine')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
      // Nor does it take the newer note's place without a press.
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    it('shows after a save here, and keeps text typed since that save', async () => {
      const { rerender } = render(field({ note: 'Old' }))
      type('Mine')
      await act(async () => fireEvent.click(saveButton()))
      rerender(field({ note: 'Theirs' }))
      expect(textbox()).toHaveValue('Theirs')
      type('Mine')
      await act(async () => fireEvent.click(saveButton()))
      type('Mine too')
      rerender(field({ note: 'Newer' }))
      expect(textbox()).toHaveValue('Mine too')
    })

    it('shows when it arrives together with the host’s clear', () => {
      const { rerender } = render(field({ note: 'Old' }))
      rerender(field({ note: 'Theirs', cleared: 1 }))
      expect(textbox()).toHaveValue('Theirs')
    })
  })

  it.each([
    ['lost', new Error('network'), 1],
    ['never stored (an older build’s page)', new UnrecognizedActionError('gone'), 0],
  ])('tells the host when a save may be stored: %s', async (_name, error, times) => {
    const onUnsure = vi.fn()
    render(field({ onUnsure }))
    fireEvent.change(textbox(), { target: { value: 'Mine' } })
    setRatingMock.mockRejectedValueOnce(error)
    await act(async () => fireEvent.click(saveButton()))
    expect(onUnsure).toHaveBeenCalledTimes(times)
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

  // The clear took the saved note; text beside a pick made since is not that note.
  it('keeps text typed beside a new pick when an earlier clear lands, as unsaved', async () => {
    const user = userEvent.setup()
    const onDirtyChange = vi.fn()
    const shown = { note: 'Gone soon', rating: 3 as DayRating, onDirtyChange }
    const { rerender } = render(field({ ...shown, stored: 4 }))
    await user.clear(textbox())
    await user.type(textbox(), 'Typed since')
    rerender(field({ ...shown, stored: null, cleared: 1 }))
    expect(textbox()).toHaveValue('Typed since')
    // The server's echo of the removed note changes nothing typed since.
    rerender(field({ ...shown, note: null, stored: null, cleared: 1 }))
    expect(textbox()).toHaveValue('Typed since')
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    // The removed note is not what the server holds any more: the same text is unsaved.
    await user.clear(textbox())
    await user.type(textbox(), 'Gone soon')
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  // The host's cleared count, its stored rating and the server's emptied note
  // can all arrive in one render, with no write in flight any more.
  it('keeps text typed beside a new pick when the clear and the emptied note arrive in one render', () => {
    const shown = { note: 'abc', stored: 4 as DayRating, busy: true }
    const { rerender } = render(field({ ...shown, rating: null }))
    rerender(field({ ...shown, rating: 3 }))
    fireEvent.change(textbox(), { target: { value: 'Typed after the clear' } })
    rerender(field({ rating: 3, stored: null, note: null, cleared: 1 }))
    expect(textbox()).toHaveValue('Typed after the clear')
  })

  // The host's clear took everything the field held when it was sent: the saved
  // note must not sit beside a rating picked before the clear's answer came back.
  it('empties text it held when a clear was sent once that clear lands, beside a rating picked since', async () => {
    const onDirtyChange = vi.fn()
    const handle = React.createRef<DayNoteFieldHandle>()
    const shown = { ref: handle, note: 'Old note', onDirtyChange }
    const [clear, land] = held()
    const { rerender } = render(field({ ...shown, rating: null, stored: 4 }))
    act(() => handle.current!.carry(null, clear))
    rerender(field({ ...shown, rating: 3, stored: 4 }))
    expect(textbox()).toHaveValue('Old note')
    await act(async () => land(null))
    rerender(field({ ...shown, rating: 3, stored: null, cleared: 1 }))
    expect(textbox()).toHaveValue('')
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })

  it('shows the reload notice when a carried write rejects from an older build (cybond-specs#49)', async () => {
    const handle = React.createRef<DayNoteFieldHandle>()
    render(field({ ref: handle }))
    const stale = Promise.reject(new UnrecognizedActionError('Server Action not found'))
    act(() => handle.current!.carry(5, stale))
    await settle()
    expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE)
  })

  describe('when it goes away', () => {
    it('treats a stored note of only zero-width characters as no note: clean, and no write', () => {
      const onDirtyChange = vi.fn()
      const { unmount } = render(field({ note: '\u200B\uFEFF', onDirtyChange }))
      expect(onDirtyChange).toHaveBeenLastCalledWith(false)
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    it('saves unsaved text with the day’s rating', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field({ rating: 2 as DayRating }))
      await user.type(textbox(), 'Unsaved')
      unmount()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 2,
        note: 'Unsaved',
        expectedRating: 2,
        noteFrom: null,
      })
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

    it.each([
      ['no clear answer', true, []],
      [
        'a refusal',
        false,
        [[{ date: DATE, rating: 4, note: 'Typed', expectedRating: 4, noteFrom: null }]],
      ],
    ])('after a host’s write in flight that ends with %s', async (_name, unsure, sends) => {
      const handle = React.createRef<DayNoteFieldHandle>()
      const unsureRef = { current: false }
      const [write, land] = held()
      const { unmount } = render(field({ ref: handle, unsureRef }))
      act(() => handle.current!.carry(5, write))
      fireEvent.change(textbox(), { target: { value: 'Typed' } })
      unmount()
      unsureRef.current = unsure
      land('Failed to save rating')
      await settle()
      expect(setRatingMock.mock.calls).toEqual(sends)
      expect(toastErrorMock).toHaveBeenCalledTimes(unsure ? 1 : 0)
    })

    describe('after its note was changed somewhere else under typed text', () => {
      const MOVED = /was changed somewhere else/

      function movedUnder(): ReturnType<typeof render> {
        const view = render(field({ note: 'First' }))
        fireEvent.change(textbox(), { target: { value: 'Mine' } })
        expect(screen.queryByText(MOVED)).not.toBeInTheDocument()
        view.rerender(field({ note: 'Theirs' }))
        expect(textbox()).toHaveValue('Mine')
        expect(screen.getByText(MOVED)).toBeInTheDocument()
        return view
      }

      it('leaving does not write over it, and says the text was not saved', async () => {
        const { unmount } = movedUnder()
        act(() => {
          window.dispatchEvent(new Event('pagehide'))
        })
        unmount()
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
        expect(toastErrorMock).toHaveBeenCalledWith(
          'Your note for Monday, December 7, 2026 was not saved.',
        )
      })

      it('“Save note” saves it, and then leaving saves later text again', async () => {
        const { rerender, unmount } = movedUnder()
        await act(async () => {
          fireEvent.click(saveButton())
        })
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(screen.queryByText(MOVED)).not.toBeInTheDocument()
        rerender(field({ note: 'Mine' }))
        fireEvent.change(textbox(), { target: { value: 'Mine, more' } })
        unmount()
        await settle()
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: 4,
          note: 'Mine, more',
          expectedRating: 4,
          noteFrom: 'Mine',
        })
        expect(toastErrorMock).not.toHaveBeenCalled()
      })

      it('forgets it once the day is cleared: the note it stood over is gone', async () => {
        const { rerender, unmount } = movedUnder()
        rerender(field({ note: 'Theirs', cleared: 1 }))
        rerender(field({ note: null, cleared: 1 }))
        fireEvent.change(textbox(), { target: { value: 'Brand new' } })
        expect(screen.queryByText(MOVED)).not.toBeInTheDocument()
        unmount()
        await settle()
        expect(setRatingMock.mock.calls).toEqual([
          [{ date: DATE, rating: 4, note: 'Brand new', expectedRating: 4, noteFrom: null }],
        ])
        expect(toastErrorMock).not.toHaveBeenCalled()
      })

      it('says nothing of it once the text is the note stored now', () => {
        const { unmount } = movedUnder()
        fireEvent.change(textbox(), { target: { value: 'Theirs' } })
        expect(screen.queryByText(MOVED)).not.toBeInTheDocument()
        unmount()
        expect(toastErrorMock).not.toHaveBeenCalled()
      })
    })

    it('writes nothing after the host cleared the day', () => {
      const { rerender, unmount } = render(field({ note: 'Was here' }))
      rerender(field({ note: 'Was here', cleared: 1 }))
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    // Nothing is left on screen to show it in, so it is said in a toast.
    it('says so, naming the day, when that save is refused or throws', async () => {
      const user = userEvent.setup()
      const failed = 'Your note for Monday, December 7, 2026 was not saved.'
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      const refused = render(field())
      await user.type(textbox(), 'Refused')
      refused.unmount()
      await act(async () => undefined)
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenLastCalledWith(failed)
      setRatingMock.mockRejectedValueOnce(new Error('offline'))
      const thrown = render(field())
      await user.type(textbox(), 'Thrown')
      thrown.unmount()
      await act(async () => undefined)
      expect(toastErrorMock).toHaveBeenCalledTimes(2)
      expect(toastErrorMock).toHaveBeenLastCalledWith(failed)
    })

    it('says only the reload notice when that save is from an older build (cybond-specs#49)', async () => {
      const user = userEvent.setup()
      setRatingMock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
      const { unmount } = render(field())
      await user.type(textbox(), 'Stale')
      unmount()
      await act(async () => undefined)
      expect(toastErrorMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).toHaveBeenLastCalledWith(STALE_BUILD_NOTICE)
    })

    it('says nothing when that save lands', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field())
      await user.type(textbox(), 'Kept')
      unmount()
      await act(async () => undefined)
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(toastErrorMock).not.toHaveBeenCalled()
    })

    // A host that passes no `stored` (the sheet, the yesterday and evening
    // cards): its `rating` is the rating the server holds, and the newest word.
    it('sends later text with the host’s latest rating while a "Save note" is in flight', async () => {
      const user = userEvent.setup()
      const land = heldSave()
      const { rerender, unmount } = render(field({ rating: 3, note: 'abc' }))
      await user.type(textbox(), 'd')
      await user.click(saveButton())
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 3,
        note: 'abcd',
        expectedRating: 3,
      })
      rerender(field({ rating: 5, note: 'abc' }))
      await user.type(textbox(), 'e')
      unmount()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 5,
        note: 'abcde',
        expectedRating: 5,
        noteFrom: 'abc',
        noteSent: 'abcd',
      })
      await act(async () => land({ data: { date: DATE, rating: 3 } }))
      expect(setRatingMock).toHaveBeenCalledTimes(2)
    })
  })

  // A reload, a closed tab or a phone putting the browser away unmounts nothing:
  // the page going out of sight saves the text the way "Save note" does.
  describe('when the page is hidden', () => {
    function hide(): void {
      fireEvent(window, new Event('pagehide'))
    }

    function setVisibility(state: DocumentVisibilityState): void {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
      fireEvent(document, new Event('visibilitychange'))
    }

    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState')
    })

    it('saves unsaved text as "Save note" does, once, on pagehide', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field({ note: 'Slept' }))
      await user.type(textbox(), ' well')
      await act(async () => hide())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 4,
        note: 'Slept well',
        expectedRating: 4,
        noteFrom: 'Slept',
      })
      expect(onSaving).toHaveBeenCalledTimes(1)
      expect(onSaved).toHaveBeenCalledWith(null)
      await act(async () => hide())
      unmount()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
    })

    it('saves when the tab is hidden, and not when it shows again', async () => {
      const user = userEvent.setup()
      render(field())
      await user.type(textbox(), 'Typed')
      act(() => setVisibility('visible'))
      expect(setRatingMock).not.toHaveBeenCalled()
      await act(async () => setVisibility('hidden'))
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 4,
        note: 'Typed',
        expectedRating: 4,
        noteFrom: null,
      })
    })

    it('shows a failed save in the host’s alert', async () => {
      const user = userEvent.setup()
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(field())
      await user.type(textbox(), 'Typed')
      await act(async () => hide())
      expect(onSaved).toHaveBeenCalledWith('Too many requests')
    })

    it('writes nothing with nothing unsaved, no stored rating, text the schema refuses, or a write in flight', async () => {
      const user = userEvent.setup()
      const unchanged = render(field({ note: 'Saved' }))
      await act(async () => hide())
      unchanged.unmount()
      const unstored = render(field({ stored: null }))
      await user.type(textbox(), 'Typed')
      await act(async () => hide())
      unstored.unmount()
      setRatingMock.mockClear()
      const refused = render(field())
      fireEvent.change(textbox(), { target: { value: 'bad\u0000text' } })
      await act(async () => hide())
      refused.unmount()
      const busy = render(field({ busy: true }))
      await user.type(textbox(), 'Typed')
      await act(async () => hide())
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(onSaving).not.toHaveBeenCalled()
      // Hiding the page is no press: nothing is answered in the host's alert either.
      expect(onSaved).not.toHaveBeenCalled()
      busy.unmount()
    })

    // Sent now, it would land before that write and could be taken back by it.
    it('writes nothing while a write of the day’s rating is in flight', async () => {
      const user = userEvent.setup()
      const [write, land] = held()
      const handle = React.createRef<DayNoteFieldHandle>()
      render(field({ ref: handle }))
      act(() => handle.current!.carry(5, write))
      await user.type(textbox(), 'Typed')
      await act(async () => hide())
      expect(setRatingMock).not.toHaveBeenCalled()
      await act(async () => land(null))
      await act(async () => hide())
      // With the rating that write left, before the host has shown it.
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 5,
        note: 'Typed',
        expectedRating: 5,
        noteFrom: null,
      })
    })

    it('stops listening once it went away', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field())
      await user.type(textbox(), 'Typed')
      unmount()
      setRatingMock.mockClear()
      await act(async () => hide())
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

  // The Today card shows a rating as soon as it is picked and saves it later
  // ("Save check-in"): `rating` is the pick, `stored` what the server holds.
  describe('for a host that shows a rating before it is saved', () => {
    const PICKED: DayRating = 5
    const STORED: DayRating = 3
    const LANDED = { data: { date: DATE, rating: PICKED } }
    /** More microtask turns than any write's promise chain is long. */
    const DRAIN_TURNS = 30

    function picked(
      overrides: Partial<DayNoteFieldProps> = {},
    ): [React.JSX.Element, React.RefObject<DayNoteFieldHandle | null>] {
      const handle = React.createRef<DayNoteFieldHandle>()
      return [field({ ref: handle, rating: PICKED, stored: STORED, ...overrides }), handle]
    }

    /** Lets a landed write's promise chain run with no render in between. */
    async function drain(): Promise<void> {
      for (let turn = 0; turn < DRAIN_TURNS; turn += 1) await Promise.resolve()
    }

    it('shows the field for a picked rating, with no "Save note" until a rating is stored', () => {
      const { rerender } = render(picked({ stored: null })[0])
      expect(textbox()).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull()
      rerender(picked({ stored: PICKED })[0])
      expect(saveButton()).toBeInTheDocument()
    })

    it('counts text typed beside a picked rating as unsaved', async () => {
      const user = userEvent.setup()
      const onDirtyChange = vi.fn()
      render(picked({ stored: null, onDirtyChange })[0])
      await user.type(textbox(), 'First note')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    })

    it('"Save note" sends the stored rating, never the unsaved pick', async () => {
      const user = userEvent.setup()
      render(picked()[0])
      await user.type(textbox(), 'Typed')
      await user.click(saveButton())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: STORED,
        note: 'Typed',
        expectedRating: STORED,
      })
    })

    // The field still shows its rating until the host's `stored` moves: the press is answered.
    it('"Save note" writes nothing after its own clear landed, and says the day was cleared', async () => {
      const user = userEvent.setup()
      const [element, handle] = picked()
      render(element)
      act(() => handle.current!.carry(null, Promise.resolve(null)))
      await settle()
      await user.type(textbox(), 'Typed')
      await user.click(saveButton())
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(onSaving).not.toHaveBeenCalled()
      expect(onSaved).toHaveBeenCalledWith(NOTE_DAY_CLEARED)
    })

    it('"Save note" sends a rating that landed before the host showed it as stored', async () => {
      const user = userEvent.setup()
      const [element, handle] = picked()
      render(element)
      act(() => handle.current!.carry(PICKED, Promise.resolve(null)))
      await drain()
      await user.type(textbox(), 'Typed')
      await user.click(saveButton())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: PICKED,
        note: 'Typed',
        expectedRating: PICKED,
      })
    })

    // Another surface's rating write of the day is still in flight (the sheet
    // reopened before its tap landed): a note sent now would land after it and
    // put the rating this field still shows back.
    describe('"Save note" beside a rating write in flight elsewhere', () => {
      /** A field that went away mid-write, and a second one for the day still showing STORED. */
      function reopened(
        write: Promise<string | null>,
        carried: DayRating | null = PICKED,
      ): () => void {
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(carried, write))
        unmount()
        return render(field({ rating: STORED })).unmount
      }

      it('waits for it, then sends the rating it leaves', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        expect(setRatingMock).not.toHaveBeenCalled()
        expect(onSaving).toHaveBeenCalledTimes(1)
        expect(saveButton()).toHaveAttribute('aria-busy', 'true')
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Newer',
          expectedRating: PICKED,
        })
        expect(onSaved).toHaveBeenLastCalledWith(null)
      })

      it('sends the rating held before it when it is refused', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        land('Too many requests')
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Newer',
          expectedRating: STORED,
        })
      })

      it('writes nothing after a clear that landed, and says the day was cleared', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        reopened(write, null)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        land(null)
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
        expect(onSaved).toHaveBeenCalledTimes(1)
        expect(onSaved).toHaveBeenCalledWith(NOTE_DAY_CLEARED)
        expect(saveButton()).toHaveAttribute('aria-busy', 'false')
      })

      // The field still shows STORED, but the server holds no rating since the clear.
      it('remembers a clear it waited for: a second press and going away write nothing', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write, null)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        land(null)
        await settle()
        await user.click(saveButton())
        expect(onSaved).toHaveBeenLastCalledWith(NOTE_DAY_CLEARED)
        expect(onSaving).toHaveBeenCalledTimes(1)
        unmount()
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
        expect(toastErrorMock).not.toHaveBeenCalled()
      })

      // A host bug must surface without leaving every later note write of the day waiting.
      it('still sends a later save of the day when the host’s answer to a waited press throws', async () => {
        const user = userEvent.setup()
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        try {
          const [write, land] = held()
          const unmount = reopened(write, null)
          onSaved.mockImplementationOnce(() => {
            throw new Error('host bug')
          })
          await user.type(textbox(), 'Newer')
          await user.click(saveButton())
          land(null)
          await settle()
          expect(unhandled).toHaveBeenCalledTimes(1)
          expect(unhandled.mock.calls[0]![0]).toEqual(new Error('host bug'))
          unmount()
          render(field({ rating: STORED }))
          await user.type(textbox(), 'Later')
          await user.click(saveButton())
          await settle()
          expect(setRatingMock).toHaveBeenCalledTimes(1)
          expect(setRatingMock).toHaveBeenCalledWith({
            date: DATE,
            rating: STORED,
            note: 'Later',
            expectedRating: STORED,
          })
          expect(saveButton()).toHaveAttribute('aria-busy', 'false')
        } finally {
          process.off('unhandledRejection', unhandled)
        }
      })

      // P5: the press sends 'Newer', going away sends what was typed after it;
      // both wait, and they go out in the order made, so the newest text lands last.
      it('sends a press and the save made on going away after it in that order', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        await user.type(textbox(), ' more')
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock.mock.calls).toEqual([
          [{ date: DATE, rating: PICKED, note: 'Newer', expectedRating: PICKED }],
          [
            {
              date: DATE,
              rating: PICKED,
              note: 'Newer more',
              expectedRating: PICKED,
              noteFrom: null,
              noteSent: 'Newer',
            },
          ],
        ])
      })

      // P8: another field of the day goes away with newer text while this press waits.
      it('sends a press and another field’s later save on going away in that order', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        reopened(write)
        await user.type(textbox(), 'Older')
        await user.click(saveButton())
        const other = render(field({ rating: STORED }))
        await user.type(screen.getAllByRole('textbox', { name: NOTE_LABEL })[1]!, 'Newest')
        other.unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock.mock.calls).toEqual([
          [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED }],
          [{ date: DATE, rating: PICKED, note: 'Newest', expectedRating: PICKED, noteFrom: null }],
        ])
      })

      // P11: nothing is left on screen to show the failure in, so a toast says it.
      it('says so in a toast when it went away and the write it waited to send failed', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        unmount()
        setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(toastErrorMock).toHaveBeenCalledWith(
          'Your note for Monday, December 7, 2026 was not saved.',
        )
      })

      // P19: the later write of the same field holds the newer text, so its
      // landing speaks for the field; a failure of both is said once.
      it('says nothing of a waited press that failed once the field’s later save landed', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        await user.type(textbox(), ' more')
        unmount()
        setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(toastErrorMock).not.toHaveBeenCalled()
      })

      it('says once that the note was not saved when the press and the later save both failed', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        await user.type(textbox(), ' more')
        unmount()
        setRatingMock
          .mockResolvedValueOnce({ error: 'Too many requests' })
          .mockResolvedValueOnce({ error: 'Too many requests' })
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(toastErrorMock).toHaveBeenCalledTimes(1)
      })

      // P12: "Save check-in" (`flush`) is a note write too: sent at once, it
      // would land before the waiting save of a field that went away, whose
      // older text (and the tap's rating) would then land over it.
      describe('and a host saves the day through the field meanwhile', () => {
        const SAVED: DayRating = 4

        /** A field that went away with 'Older' unsaved, then a host's field holding 'Newer'. */
        function flushing(): React.RefObject<DayNoteFieldHandle | null> {
          const [write] = held()
          const unmount = reopened(write)
          fireEvent.change(textbox(), { target: { value: 'Older' } })
          unmount()
          const handle = React.createRef<DayNoteFieldHandle>()
          render(field({ ref: handle, rating: SAVED, stored: STORED }))
          fireEvent.change(textbox(), { target: { value: 'Newer' } })
          return handle
        }

        it('sends its save after the waiting one, so the newest text lands last', async () => {
          const handle = flushing()
          let flushed: Promise<string | null> = Promise.resolve('unset')
          act(() => {
            flushed = handle.current!.flush(SAVED)
          })
          expect(setRatingMock).not.toHaveBeenCalled()
          for (const land of landers) land(null)
          await settle()
          expect(setRatingMock.mock.calls).toEqual([
            [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED, noteFrom: null }],
            [{ date: DATE, rating: SAVED, note: 'Newer' }],
          ])
          await expect(flushed).resolves.toBeNull()
        })

        it('still sends text the schema refuses once it has waited', async () => {
          const handle = flushing()
          fireEvent.change(textbox(), { target: { value: 'Bad\u0000' } })
          act(() => {
            void handle.current!.flush(SAVED)
          })
          expect(setRatingMock).not.toHaveBeenCalled()
          for (const land of landers) land(null)
          await settle()
          expect(setRatingMock.mock.calls).toEqual([
            [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED, noteFrom: null }],
            [{ date: DATE, rating: SAVED, note: 'Bad\u0000' }],
          ])
        })

        // P12b: the older text doesn't land after the save, and the rating the host
        // shows was not picked there, so the one just saved elsewhere stays.
        it('lands last, and keeps the rating that landed when it changes none itself', async () => {
          const handle = flushing()
          act(() => {
            void handle.current!.flush(STORED)
          })
          for (const land of landers) land(null)
          await settle()
          expect(setRatingMock.mock.calls).toEqual([
            [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED, noteFrom: null }],
            [{ date: DATE, rating: PICKED, note: 'Newer', expectedRating: PICKED }],
          ])
        })

        it('saves nothing when it changes no rating and the waited write cleared the day', async () => {
          const [write, land] = held()
          const handle = React.createRef<DayNoteFieldHandle>()
          trackDayWrite(
            DATE,
            null,
            STORED,
            write.then((failure) => failure === null),
          )
          render(field({ ref: handle, rating: STORED }))
          fireEvent.change(textbox(), { target: { value: 'Newer' } })
          let flushed: Promise<string | null> = Promise.resolve('unset')
          act(() => {
            flushed = handle.current!.flush(STORED)
          })
          land(null)
          await settle()
          expect(setRatingMock).not.toHaveBeenCalled()
          await expect(flushed).resolves.toBe(NOTE_DAY_CLEARED)
          expect(textbox()).toHaveValue('Newer')
        })

        it.each(['flush', 'Save note'])(
          'a waiting %s sends nothing once the write before it had no clear answer',
          async (way) => {
            const [write, land] = held()
            const handle = React.createRef<DayNoteFieldHandle>()
            const unsureRef = { current: false }
            trackDayWrite(
              DATE,
              PICKED,
              STORED,
              write.then((failure) => failure === null),
            )
            render(field({ ref: handle, rating: STORED, unsureRef }))
            fireEvent.change(textbox(), { target: { value: 'Newer' } })
            let flushed: Promise<string | null> = Promise.resolve(NOTE_SAVE_FAILED)
            act(() => {
              if (way === 'flush') flushed = handle.current!.flush(SAVED)
              else fireEvent.click(saveButton())
            })
            unsureRef.current = true
            land('Failed to save rating')
            await settle()
            expect(setRatingMock).not.toHaveBeenCalled()
            await expect(flushed).resolves.toBe(NOTE_SAVE_FAILED)
            if (way === 'Save note') expect(onSaved).toHaveBeenLastCalledWith(NOTE_SAVE_FAILED)
            expect(textbox()).toHaveValue('Newer')
            expect(saveButton()).toHaveAttribute('aria-disabled', 'false')
          },
        )

        // Its rating write is in flight once it goes out: a save waiting behind it
        // goes out once it lands, with its rating.
        it('makes a save queued after it wait for its rating, then carry it', async () => {
          const handle = flushing()
          act(() => {
            void handle.current!.flush(SAVED)
          })
          const later = render(field({ rating: STORED }))
          fireEvent.change(screen.getAllByRole('textbox', { name: NOTE_LABEL })[1]!, {
            target: { value: 'Latest' },
          })
          later.unmount()
          setRatingMock.mockResolvedValueOnce({ data: { date: DATE, rating: PICKED } })
          const landSave = heldSave()
          for (const land of landers.slice(0, 1)) land(null)
          await settle()
          expect(setRatingMock).toHaveBeenCalledTimes(2)
          landSave({ data: { date: DATE, rating: SAVED } })
          await settle()
          expect(setRatingMock.mock.calls).toEqual([
            [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED, noteFrom: null }],
            [{ date: DATE, rating: SAVED, note: 'Newer' }],
            [{ date: DATE, rating: SAVED, note: 'Latest', expectedRating: SAVED, noteFrom: null }],
          ])
        })
      })

      // As without a wait: the server's reason for refusing it is what shows.
      it('still sends text the schema refuses once it has waited', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        reopened(write)
        fireEvent.change(textbox(), { target: { value: 'Bad\u0000' } })
        await user.click(saveButton())
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Bad\u0000',
          expectedRating: PICKED,
        })
      })

      it('sends once, for a second press and for going away while it waits', async () => {
        const user = userEvent.setup()
        const [write, land] = held()
        const unmount = reopened(write)
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        await user.click(saveButton())
        unmount()
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Newer',
          expectedRating: PICKED,
        })
      })
    })

    describe('when it goes away', () => {
      it('writes nothing while no rating is stored, so a pick is never saved by leaving', async () => {
        const user = userEvent.setup()
        const { unmount } = render(picked({ stored: null })[0])
        await user.type(textbox(), 'Typed')
        unmount()
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('saves unsaved text with the stored rating, not the pick', async () => {
        const user = userEvent.setup()
        const { unmount } = render(picked()[0])
        await user.type(textbox(), 'Typed')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Typed',
          expectedRating: STORED,
          noteFrom: null,
        })
      })

      // Stored 3, pick 5, "Save check-in" in flight, one more character, away:
      // the last write must not put 3 back over the 5 that just landed.
      it('waits for a flush carrying a new rating, then sends the later text with that rating', async () => {
        const user = userEvent.setup()
        const land = heldSave()
        const [element, handle] = picked()
        const { unmount } = render(element)
        await user.type(textbox(), 'Abc')
        act(() => {
          void handle.current!.flush(PICKED)
        })
        await user.type(textbox(), 'd')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: PICKED, note: 'Abc' })
        land(LANDED)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Abcd',
          expectedRating: PICKED,
          noteFrom: null,
          noteSent: 'Abc',
        })
      })

      it('falls back to the stored rating when that flush is refused', async () => {
        const user = userEvent.setup()
        const land = heldSave()
        const [element, handle] = picked()
        const { unmount } = render(element)
        await user.type(textbox(), 'Abc')
        act(() => {
          void handle.current!.flush(PICKED)
        })
        await user.type(textbox(), 'd')
        unmount()
        land({ error: 'Too many requests' })
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Abcd',
          expectedRating: STORED,
          noteFrom: null,
          noteSent: 'Abc',
        })
      })

      it('writes nothing more when a refused first save leaves no stored rating', async () => {
        const user = userEvent.setup()
        const land = heldSave()
        const [element, handle] = picked({ stored: null })
        const { unmount } = render(element)
        await user.type(textbox(), 'Abc')
        act(() => {
          void handle.current!.flush(PICKED)
        })
        await user.type(textbox(), 'd')
        unmount()
        land({ error: 'Too many requests' })
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
      })

      it('does not repeat a flush in flight for the same text, whatever its rating', async () => {
        const user = userEvent.setup()
        const land = heldSave()
        const [element, handle] = picked()
        const { unmount } = render(element)
        await user.type(textbox(), 'Abc')
        act(() => {
          void handle.current!.flush(PICKED)
        })
        unmount()
        land(LANDED)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
      })

      it('sends later text at once when the write in flight carries the stored rating', async () => {
        const user = userEvent.setup()
        heldSave()
        const { unmount } = render(picked({ rating: STORED })[0])
        await user.type(textbox(), 'Abc')
        await user.click(saveButton())
        await user.type(textbox(), 'd')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Abcd',
          expectedRating: STORED,
          noteFrom: null,
          noteSent: 'Abc',
        })
      })

      // The host's own write of a changed rating alone (no note text to send).
      it('waits for the host’s own rating write, then sends the text with that rating', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, hostWrite))
        await user.type(textbox(), 'Typed in flight')
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Typed in flight',
          expectedRating: PICKED,
          noteFrom: null,
        })
      })

      it('sends the text with the stored rating when the host’s rating write failed', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, hostWrite))
        await user.type(textbox(), 'Typed in flight')
        unmount()
        land('Failed to save rating')
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Typed in flight',
          expectedRating: STORED,
          noteFrom: null,
        })
      })

      // A clear is a rating write too: the note went with the row, so nothing follows it.
      it('waits for the host’s clear in flight and writes nothing once it landed', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked({ note: 'Abc' })
        const { unmount } = render(element)
        act(() => handle.current!.carry(null, hostWrite))
        await user.type(textbox(), 'd')
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('sends the text with the stored rating when the host’s clear was refused', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked({ note: 'Abc' })
        const { unmount } = render(element)
        act(() => handle.current!.carry(null, hostWrite))
        await user.type(textbox(), 'd')
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land('Failed to save rating')
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Abcd',
          expectedRating: STORED,
          noteFrom: 'Abc',
        })
      })

      it('treats a host write that throws as refused, with no unhandled rejection', async () => {
        const user = userEvent.setup()
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        let fail: (reason: Error) => void = () => undefined
        try {
          const hostWrite = new Promise<string | null>((_, reject) => (fail = reject))
          // The host looks after its own promise; the field must look after what it chains.
          hostWrite.catch(() => null)
          const [element, handle] = picked()
          const { unmount } = render(element)
          act(() => handle.current!.carry(PICKED, hostWrite))
          await user.type(textbox(), 'Typed in flight')
          unmount()
          fail(new Error('network'))
          await settle()
          expect(setRatingMock).toHaveBeenCalledTimes(1)
          expect(setRatingMock).toHaveBeenCalledWith({
            date: DATE,
            rating: STORED,
            note: 'Typed in flight',
            expectedRating: STORED,
            noteFrom: null,
          })
          expect(unhandled).not.toHaveBeenCalled()
        } finally {
          // Settles even when an assertion above failed, so the write leaves the registry.
          fail(new Error('network'))
          await settle()
          process.off('unhandledRejection', unhandled)
        }
      })

      it('keeps waiting for a later write when an earlier one lands', async () => {
        const user = userEvent.setup()
        const [first, landFirst] = held()
        const [second, landSecond] = held()
        const LATER: DayRating = 2
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, first))
        act(() => handle.current!.carry(LATER, second))
        landFirst(null)
        await settle()
        await user.type(textbox(), 'Typed in flight')
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        landSecond(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: LATER,
          note: 'Typed in flight',
          expectedRating: LATER,
          noteFrom: null,
        })
      })

      // A write that landed is known at once, not only once the host has
      // re-rendered the field with it as `stored`.
      it('sends the text with a rating that landed before the host showed it as stored', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, hostWrite))
        await user.type(textbox(), 'Typed in flight')
        land(null)
        await drain()
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Typed in flight',
          expectedRating: PICKED,
          noteFrom: null,
        })
      })

      it('writes nothing after a clear that landed before the host showed the day as cleared', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked({ note: 'Abc' })
        const { unmount } = render(element)
        act(() => handle.current!.carry(null, hostWrite))
        await user.type(textbox(), 'd')
        land(null)
        await drain()
        unmount()
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('falls back to a rating that landed earlier when a later write is refused', async () => {
        const user = userEvent.setup()
        const [first, landFirst] = held()
        const [second, landSecond] = held()
        const LATER: DayRating = 2
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, first))
        act(() => handle.current!.carry(LATER, second))
        await user.type(textbox(), 'Typed in flight')
        landFirst(null)
        await drain()
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        landSecond('Failed to save rating')
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Typed in flight',
          expectedRating: PICKED,
          noteFrom: null,
        })
      })

      // The rating that just landed is the one the server holds: a note write
      // carrying it changes no rating, so later text does not wait for it.
      it('sends later text at once when the write in flight carries the rating that just landed', async () => {
        const user = userEvent.setup()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, Promise.resolve(null)))
        await drain()
        await user.type(textbox(), 'Abc')
        heldSave()
        act(() => {
          void handle.current!.flush(PICKED)
        })
        await user.type(textbox(), 'd')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Abcd',
          expectedRating: PICKED,
          noteFrom: null,
          noteSent: 'Abc',
        })
      })

      // Another surface rates the day while this save waits (a sheet reopened, a
      // card on the next page): server actions go out one at a time in the order
      // called, so a save sent with the first write's rating would land last and
      // put that rating back over the newer one.
      it('waits for a rating write another surface starts meanwhile, then sends its rating', async () => {
        const user = userEvent.setup()
        const [first, landFirst] = held()
        const [second, landSecond] = held()
        const LATER: DayRating = 4
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, first))
        await user.type(textbox(), 'Typed')
        unmount()
        const other = React.createRef<DayNoteFieldHandle>()
        render(field({ ref: other, rating: PICKED }))
        act(() => other.current!.carry(LATER, second))
        landFirst(null)
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
        landSecond(null)
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: LATER,
          note: 'Typed',
          expectedRating: LATER,
          noteFrom: null,
        })
      })

      it('keeps the rating that landed when the other surface’s write is refused', async () => {
        const user = userEvent.setup()
        const [first, landFirst] = held()
        const [second, landSecond] = held()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, first))
        await user.type(textbox(), 'Typed')
        unmount()
        const other = React.createRef<DayNoteFieldHandle>()
        render(field({ ref: other, rating: PICKED }))
        act(() => other.current!.carry(2, second))
        landFirst(null)
        await settle()
        landSecond('Too many requests')
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: PICKED,
          note: 'Typed',
          expectedRating: PICKED,
          noteFrom: null,
        })
      })

      // Both wait for the rating write, and go out in the order made: the newer
      // text, sent last, lands last.
      it('sends a waiting save before a "Save note" pressed after it, both with the new rating', async () => {
        const user = userEvent.setup()
        const [hostWrite, land] = held()
        const [element, handle] = picked()
        const { unmount } = render(element)
        act(() => handle.current!.carry(PICKED, hostWrite))
        await user.type(textbox(), 'Older')
        unmount()
        render(field({ rating: STORED }))
        await user.type(textbox(), 'Newer')
        await user.click(saveButton())
        expect(setRatingMock).not.toHaveBeenCalled()
        land(null)
        await settle()
        expect(setRatingMock.mock.calls).toEqual([
          [{ date: DATE, rating: PICKED, note: 'Older', expectedRating: PICKED, noteFrom: null }],
          [{ date: DATE, rating: PICKED, note: 'Newer', expectedRating: PICKED }],
        ])
      })

      it('waits only for writes of its own day', async () => {
        const user = userEvent.setup()
        const other = React.createRef<DayNoteFieldHandle>()
        render(field({ ref: other, date: '2026-12-06', rating: 2 }))
        act(() => other.current!.carry(3, held()[0]))
        const { unmount } = render(picked()[0])
        await user.type(screen.getAllByRole('textbox', { name: NOTE_LABEL })[1]!, 'Typed')
        unmount()
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: STORED,
          note: 'Typed',
          expectedRating: STORED,
          noteFrom: null,
        })
      })

      it('follows the host’s stored rating once it moves after a write landed', async () => {
        const user = userEvent.setup()
        const LATER: DayRating = 2
        const [element, handle] = picked()
        const { rerender, unmount } = render(element)
        act(() => handle.current!.carry(PICKED, Promise.resolve(null)))
        await settle()
        rerender(picked({ ref: handle, stored: LATER })[0])
        await user.type(textbox(), 'Typed later')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: DATE,
          rating: LATER,
          note: 'Typed later',
          expectedRating: LATER,
          noteFrom: null,
        })
      })
    })
  })

  // #268: a note write names the rating this tab holds (`expectedRating`), and
  // the server applies it only while the day still holds that rating, so a
  // stale tab cannot put back a rating changed elsewhere or re-create a cleared day.
  describe('against a day changed in another tab', () => {
    it('"Save note" expects the rating it sends', async () => {
      const user = userEvent.setup()
      render(field({ rating: 3 as DayRating }))
      await user.type(textbox(), 'A long walk')
      await user.click(saveButton())
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 3,
        note: 'A long walk',
        expectedRating: 3,
      })
    })

    it('the save made on going away expects the rating it sends', async () => {
      const user = userEvent.setup()
      const { unmount } = render(field({ rating: 2 as DayRating }))
      await user.type(textbox(), 'Unsaved')
      unmount()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 2,
        note: 'Unsaved',
        expectedRating: 2,
        noteFrom: null,
      })
    })

    it('the save made as the page hides expects the rating it sends', async () => {
      const user = userEvent.setup()
      render(field({ rating: 2 as DayRating }))
      await user.type(textbox(), 'Unsaved')
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 2,
        note: 'Unsaved',
        expectedRating: 2,
        noteFrom: null,
      })
    })

    it('a host’s flush of the rating it holds expects it; one that changes the rating does not', async () => {
      const user = userEvent.setup()
      const handle = React.createRef<DayNoteFieldHandle>()
      render(field({ ref: handle, rating: 4 as DayRating }))
      await user.type(textbox(), 'Same rating')
      await act(async () => {
        await handle.current!.flush(4)
      })
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 4,
        note: 'Same rating',
        expectedRating: 4,
      })
      await user.type(textbox(), '!')
      // A new rating is the person's own pick: it is written as picked.
      await act(async () => {
        await handle.current!.flush(5)
      })
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 5,
        note: 'Same rating!',
      })
    })

    it('shows the server’s refusal and keeps the text unsaved', async () => {
      const user = userEvent.setup()
      const refusal = 'This day was changed somewhere else, so the note was not saved.'
      setRatingMock.mockResolvedValueOnce({ error: refusal })
      const onDirtyChange = vi.fn()
      render(field({ onDirtyChange }))
      await user.type(textbox(), 'Typed in a stale tab')
      await user.click(saveButton())
      await settle()
      expect(onSaved).toHaveBeenCalledWith(refusal)
      expect(textbox()).toHaveValue('Typed in a stale tab')
      expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    })
  })

  // The visible count changes with every key; a screen reader hears it once typing pauses.
  describe('the characters left', () => {
    const NEAR_CAP = 'a'.repeat(MAX_DAY_NOTE_LENGTH - 5)

    function announcer(): HTMLElement {
      return document.querySelector<HTMLElement>('[data-note-count-announcer]')!
    }

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('announces the count once typing pauses, not on every key', () => {
      render(field())
      const count = document.querySelector<HTMLElement>('[data-note-count]')!
      expect(count).not.toHaveAttribute('aria-live')
      expect(announcer()).toHaveAttribute('aria-live', 'polite')
      fireEvent.change(textbox(), { target: { value: NEAR_CAP } })
      expect(count).toHaveTextContent('5 characters left')
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS - 1))
      fireEvent.change(textbox(), { target: { value: `${NEAR_CAP}b` } })
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS - 1))
      expect(announcer()).toBeEmptyDOMElement()
      act(() => vi.advanceTimersByTime(1))
      expect(announcer()).toHaveTextContent('4 characters left')
    })

    it('says nothing for a long note the field opens with, nor once the text is short again', () => {
      render(field({ note: NEAR_CAP }))
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS))
      expect(announcer()).toBeEmptyDOMElement()
      fireEvent.change(textbox(), { target: { value: `${NEAR_CAP}b` } })
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS))
      expect(announcer()).toHaveTextContent('4 characters left')
      fireEvent.change(textbox(), { target: { value: 'Short' } })
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS))
      expect(announcer()).toBeEmptyDOMElement()
    })

    it('announces nothing after it went away', () => {
      const consoleError = vi.spyOn(console, 'error')
      const { unmount } = render(field())
      fireEvent.change(textbox(), { target: { value: NEAR_CAP } })
      unmount()
      act(() => vi.advanceTimersByTime(NOTE_COUNT_PAUSE_MS))
      expect(consoleError).not.toHaveBeenCalled()
      consoleError.mockRestore()
      expect(vi.getTimerCount()).toBe(0)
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

// A save made on its own (hidden, left) names the note it started from, and the
// server answers the note it then holds: both texts when they differ.
describe('DayNoteField: a save made on its own keeps both notes', () => {
  const MOVED = /This note was changed somewhere else/
  const NOT_SAVED = 'Your note for Monday, December 7, 2026 was not saved.'
  const answer = (note: string | null): object => ({ data: { date: DATE, rating: 4, note } })
  const hide = (): Promise<void> =>
    act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })
  const type = (value: string): boolean => fireEvent.change(textbox(), { target: { value } })
  const sent = (index: number): unknown => setRatingMock.mock.calls[index]?.[0]

  it('names the started-from note on hide and shows the note both texts make', async () => {
    setRatingMock.mockResolvedValue(answer('other\nnew'))
    render(field({ note: 'old' }))
    type('new')
    await hide()
    expect(sent(0)).toEqual({
      date: DATE,
      rating: 4,
      note: 'new',
      expectedRating: 4,
      noteFrom: 'old',
    })
    expect(textbox()).toHaveValue('other\nnew')
    expect(onSaved).toHaveBeenLastCalledWith(null)
    expect(screen.queryByText(MOVED)).toBeNull()
    await hide()
    expect(setRatingMock).toHaveBeenCalledTimes(1)
    type('other\nnew too')
    await hide()
    expect(sent(1)).toMatchObject({ note: 'other\nnew too', noteFrom: 'other\nnew' })
  })

  it('a press sends no started-from note', async () => {
    render(field({ note: 'old' }))
    type('new')
    await act(async () => fireEvent.click(saveButton()))
    expect(sent(0)).toEqual({ date: DATE, rating: 4, note: 'new', expectedRating: 4 })
  })

  it('after a lost answer names the text already sent, on hide and on leaving', async () => {
    setRatingMock.mockRejectedValue(new Error('offline'))
    const { unmount } = render(field({ note: 'old' }))
    type('a')
    await hide()
    type('ab')
    await hide()
    expect(sent(1)).toMatchObject({ note: 'ab', noteFrom: 'old', noteSent: 'a' })
    type('abc')
    await act(async () => unmount())
    expect(sent(2)).toMatchObject({ note: 'abc', noteFrom: 'old', noteSent: 'ab' })
  })

  it('leaving mid-save names the text on its way beside the note before it', async () => {
    setRatingMock.mockReturnValueOnce(new Promise(() => {}))
    const { unmount } = render(field({ note: 'old' }))
    type('a')
    fireEvent.click(saveButton())
    type('ab')
    await act(async () => unmount())
    expect(sent(1)).toMatchObject({ note: 'ab', noteFrom: 'old', noteSent: 'a' })
  })

  it.each([
    ['a note with no room', 'new'],
    ['an emptied note', ''],
  ])('%s: keeps the text on screen and says it was not saved', async (_name, value) => {
    setRatingMock.mockResolvedValue(answer('other'))
    const { container } = render(field({ note: 'old' }))
    type(value)
    await hide()
    expect(textbox()).toHaveValue(value)
    expect(onSaved).toHaveBeenLastCalledWith(NOT_SAVED)
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    await hide()
    expect(setRatingMock).toHaveBeenCalledTimes(1)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('text typed while both were being kept stays, beside the line that the note moved', async () => {
    let land: (value: object) => void = () => {}
    setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    render(field({ note: 'old' }))
    type('a')
    await hide()
    type('ab')
    await act(async () => land(answer('other\na')))
    expect(textbox()).toHaveValue('ab')
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    await hide()
    expect(setRatingMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['other\nnew', 0],
    ['other', 1],
  ])('leaving, answered %j, says so only when the text was not kept', async (note, toasts) => {
    setRatingMock.mockResolvedValue(answer(note))
    const { unmount } = render(field({ note: 'old' }))
    type('new')
    await act(async () => unmount())
    expect(sent(0)).toMatchObject({ note: 'new', noteFrom: 'old', expectedRating: 4 })
    expect(toastErrorMock).toHaveBeenCalledTimes(toasts)
    if (toasts > 0) expect(toastErrorMock).toHaveBeenCalledWith(NOT_SAVED)
  })

  it('typing on from the note stored now starts from it: no line, and it saves on its own', async () => {
    const { rerender } = render(field({ note: 'old' }))
    type('new')
    rerender(field({ note: 'other' }))
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    type('other')
    type('other, more')
    expect(screen.queryByText(MOVED)).toBeNull()
    await hide()
    expect(sent(0)).toMatchObject({ note: 'other, more', noteFrom: 'other' })
  })

  it('a note changed and changed back is not said to be another one', async () => {
    const { rerender } = render(field({ note: 'old' }))
    type('new')
    rerender(field({ note: 'other' }))
    rerender(field({ note: 'a third' }))
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    rerender(field({ note: 'old' }))
    expect(screen.queryByText(MOVED)).toBeNull()
    await hide()
    expect(sent(0)).toMatchObject({ note: 'new', noteFrom: 'old' })
  })

  // A page read says nothing of when it began: one from before the answer shows
  // the note the text started from, while the day still holds the other one.
  it('an older read after the answer leaves the line that the note was changed', async () => {
    const { rerender } = render(field({ note: 'old' }))
    type('a')
    await act(async () => fireEvent.click(saveButton()))
    type('ab')
    setRatingMock.mockResolvedValue(answer('other'))
    await hide()
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    rerender(field({ note: 'a' }))
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    // Not from the older note either, once the text was that one.
    type('a')
    type('abc')
    expect(screen.getByText(MOVED)).toBeInTheDocument()
    expect(textbox()).toHaveValue('abc')
    // The note the answer named is under the text: nothing else is.
    rerender(field({ note: 'other' }))
    type('other')
    type('other, more')
    expect(screen.queryByText(MOVED)).toBeNull()
  })

  // Named as started from, the newer note would read as unchanged and be replaced.
  it.each(['old', null])(
    'leaving with a changed note and a rating on its way names the note the text started from: %s',
    async (note) => {
      const ref = React.createRef<DayNoteFieldHandle>()
      const [write, land] = held()
      const { rerender, unmount } = render(field({ ref, note }))
      type('new')
      rerender(field({ ref, note: 'other' }))
      act(() => ref.current!.carry(5, write))
      await act(async () => unmount())
      expect(setRatingMock).not.toHaveBeenCalled()
      await act(async () => land(null))
      await settle()
      expect(setRatingMock.mock.calls).toEqual([
        [{ date: DATE, rating: 5, note: 'new', expectedRating: 5, noteFrom: note }],
      ])
    },
  )

  it('leaving while the host writes names the note before one that has just arrived', async () => {
    const { rerender, unmount } = render(field({ note: 'old' }))
    type('new')
    rerender(field({ note: 'other', busy: true }))
    await act(async () => unmount())
    expect(sent(0)).toMatchObject({ note: 'new', noteFrom: 'old' })
  })

  it('text not kept on hide still names the note it started from when left mid-rating', async () => {
    setRatingMock.mockResolvedValue(answer('other'))
    const ref = React.createRef<DayNoteFieldHandle>()
    const [write, land] = held()
    const { unmount } = render(field({ ref, note: 'old' }))
    type('new')
    await hide()
    act(() => ref.current!.carry(5, write))
    await act(async () => unmount())
    await act(async () => land(null))
    await settle()
    expect(sent(1)).toMatchObject({ note: 'new', rating: 5, noteFrom: 'old', noteSent: 'new' })
  })
})
