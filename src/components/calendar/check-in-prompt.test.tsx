import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_IN_PROMPT_DISMISSED_PREFIX, type CheckInPromptEvent } from '@/lib/check-in-prompt'
import type { DayRating } from '@/lib/day-rating'
import { CheckInPrompt } from './check-in-prompt'

vi.mock('@/components/layout/nav-progress', () => ({ LinkPendingReporter: () => null }))

const setRatingMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
}))

const ZONE = 'America/New_York'
const DISMISSED_TODAY = `${CHECK_IN_PROMPT_DISMISSED_PREFIX}user-a:2026-12-07`
const MINUTE_MS = 60_000
/** A key the prompt does not own: clearing old dismissals must leave it be. */
const UNRELATED_KEY = 'theme'

// Monday, December 7, 2026 in New York (EST, UTC-5): a walk 09:00–10:00 and
// reading 13:00–14:00 local.
const EVENTS: readonly CheckInPromptEvent[] = [
  { start: '2026-12-07T14:00:00.000Z', end: '2026-12-07T15:00:00.000Z' },
  { start: '2026-12-07T18:00:00.000Z', end: '2026-12-07T19:00:00.000Z' },
]
const LUNCHTIME = '2026-12-07T18:30:00.000Z' // 13:30 local, reading still on
const EVENING = '2026-12-08T00:00:00.000Z' // 19:00 local

const DATE = '2026-12-07'

function prompt(
  checkedIn = false,
  rating: DayRating | null = null,
  note: string | null = null,
  userId = 'user-a',
): React.JSX.Element {
  return (
    <CheckInPrompt
      userId={userId}
      timeZone={ZONE}
      events={EVENTS}
      checkedIn={checkedIn}
      date={DATE}
      rating={rating}
      note={note}
    />
  )
}

function renderPrompt(
  checkedIn = false,
  rating: DayRating | null = null,
): ReturnType<typeof render> {
  return render(prompt(checkedIn, rating))
}

function ratingGroup(): HTMLElement {
  return screen.getByRole('radiogroup', { name: 'How was today?' })
}

function chosenRating(): string | null {
  const chosen = within(ratingGroup())
    .getAllByRole('radio')
    .find((radio) => radio.getAttribute('aria-checked') === 'true')
  return chosen?.getAttribute('aria-label') ?? null
}

async function tapRating(rating: DayRating): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('radio', { name: `Rate today ${rating} of 5` }))
  })
}

function card(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Check in on today' })
}

function dismissButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Dismiss the check-in reminder for today' })
}

describe('CheckInPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date(EVENING))
    window.localStorage.clear()
    setRatingMock.mockReset().mockResolvedValue({ data: { date: DATE, rating: 4 } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('renders nothing on the server, so hydration never depends on the clock', () => {
    const html = renderToString(prompt())
    expect(html).toBe('')
  })

  it('shows in the evening, linking to the check-in page', () => {
    renderPrompt()
    expect(card()).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Check in on today' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Check in' })).toHaveAttribute(
      'href',
      '/check-in?from=calendar',
    )
  })

  it('stays hidden while the day is still running', () => {
    vi.setSystemTime(new Date(LUNCHTIME))
    renderPrompt()
    expect(card()).toBeNull()
  })

  it('appears once the last event ends, without a reload', () => {
    vi.setSystemTime(new Date(LUNCHTIME))
    renderPrompt()
    // 13:30 → 14:00 local, when the reading block ends.
    act(() => {
      vi.advanceTimersByTime(30 * MINUTE_MS)
    })
    expect(card()).toBeInTheDocument()
  })

  it('stays hidden once today’s check-in is saved', () => {
    renderPrompt(true)
    expect(card()).toBeNull()
  })

  it('hides for the rest of the day once dismissed, and remembers it', () => {
    const { unmount } = renderPrompt()
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(window.localStorage.getItem(DISMISSED_TODAY)).not.toBeNull()
    unmount()
    renderPrompt()
    expect(card()).toBeNull()
  })

  it('moves focus on to the first control after the card when dismissed', () => {
    render(
      <>
        {prompt()}
        <div>
          <p>Week of December 7</p>
          <button type="button" disabled>
            Previous
          </button>
          <button type="button">Today</button>
        </div>
      </>,
    )
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(screen.getByRole('button', { name: 'Today' })).toHaveFocus()
  })

  // The calendar's hidden live line comes between the card and its header.
  it('looks past an element that holds no control', () => {
    render(
      <>
        {prompt()}
        <p aria-live="polite" className="sr-only" />
        <div>
          <button type="button">Previous day</button>
        </div>
        <div>
          <button type="button">Next day</button>
        </div>
      </>,
    )
    fireEvent.click(dismissButton())
    expect(screen.getByRole('button', { name: 'Previous day' })).toHaveFocus()
  })

  // Focus on an unrendered (display: none) button is a no-op that drops it to
  // <body>, so the next control Tab would reach is the one that takes it.
  it('skips controls that are not rendered, as Tab does', () => {
    render(
      <>
        {prompt()}
        <div>
          <aside style={{ display: 'none' }}>
            <button type="button">Previous month</button>
          </aside>
          <button type="button">Previous week</button>
        </div>
      </>,
    )
    fireEvent.click(dismissButton())
    expect(screen.getByRole('button', { name: 'Previous week' })).toHaveFocus()
  })

  // Safari before 17.4 has no checkVisibility; Dismiss must still work there.
  it('falls back to layout boxes where checkVisibility is missing', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility')
    Reflect.deleteProperty(Element.prototype, 'checkVisibility')
    const rects = vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (
      this: Element,
    ) {
      const hidden = this.closest('aside') !== null
      return { length: hidden ? 0 : 1 } as DOMRectList
    })
    try {
      render(
        <>
          {prompt()}
          <div>
            <aside>
              <button type="button">Previous month</button>
            </aside>
            <button type="button">Previous week</button>
          </div>
        </>,
      )
      fireEvent.click(dismissButton())
      expect(card()).toBeNull()
      expect(window.localStorage.getItem(DISMISSED_TODAY)).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Previous week' })).toHaveFocus()
    } finally {
      rects.mockRestore()
      if (descriptor) Object.defineProperty(Element.prototype, 'checkVisibility', descriptor)
    }
  })

  it('drops focus to the body when nothing after the card can take it', () => {
    render(
      <>
        {prompt()}
        <p>Nothing to focus</p>
      </>,
    )
    const button = dismissButton()
    button.focus()
    fireEvent.click(button)
    expect(card()).toBeNull()
    expect(document.body).toHaveFocus()
  })

  it('shows again the next evening after a dismissal', () => {
    window.localStorage.setItem(`${CHECK_IN_PROMPT_DISMISSED_PREFIX}user-a:2026-12-06`, '1')
    renderPrompt()
    expect(card()).toBeInTheDocument()
  })

  it('drops older days’ dismissals when it stores today’s', () => {
    const yesterday = `${CHECK_IN_PROMPT_DISMISSED_PREFIX}user-a:2026-12-06`
    window.localStorage.setItem(yesterday, '1')
    window.localStorage.setItem(UNRELATED_KEY, 'dark')
    renderPrompt()
    fireEvent.click(dismissButton())
    expect(window.localStorage.getItem(yesterday)).toBeNull()
    expect(window.localStorage.getItem(DISMISSED_TODAY)).not.toBeNull()
    expect(window.localStorage.getItem(UNRELATED_KEY)).toBe('dark')
  })

  it('still shows, and still dismisses, when storage is blocked', () => {
    // Blocked storage (Safari private, a denied permission) throws on access to
    // `localStorage` itself.
    const access = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    renderPrompt()
    expect(card()).toBeInTheDocument()
    fireEvent.click(dismissButton())
    expect(card()).toBeNull()
    expect(access).toHaveBeenCalled()
  })

  it('dismisses for this page when storage refuses the write', () => {
    const setItem = vi.fn(() => {
      throw new Error('QuotaExceededError')
    })
    const readOnly = {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem,
      removeItem: vi.fn(),
    } as unknown as Storage
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue(readOnly)
    renderPrompt()
    fireEvent.click(dismissButton())
    expect(setItem).toHaveBeenCalledWith(DISMISSED_TODAY, expect.any(String))
    expect(card()).toBeNull()
    // A minute later the in-memory dismissal still holds.
    act(() => {
      vi.advanceTimersByTime(MINUTE_MS)
    })
    expect(card()).toBeNull()
  })

  it('gives the link and the dismiss button 44px targets', () => {
    renderPrompt()
    expect(screen.getByRole('link', { name: 'Check in' })).toHaveClass('min-h-11')
    expect(dismissButton()).toHaveClass('size-11')
  })

  it('outlines the link, leaving the filled button to the calendar header', () => {
    renderPrompt()
    const link = screen.getByRole('link', { name: 'Check in' })
    expect(link).toHaveClass('border', 'border-input', 'bg-background')
    expect(link).not.toHaveClass('bg-primary')
  })

  it('stops its clock when it unmounts', () => {
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const { unmount } = renderPrompt()
    unmount()
    expect(clear).toHaveBeenCalled()
  })

  it('has no axe violations', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(EVENING))
    const { container } = render(<main>{prompt()}</main>)
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('day rating (cybond-specs#34)', () => {
    it('offers "How was today?" with the day’s saved rating chosen', () => {
      renderPrompt(false, 2)
      expect(chosenRating()).toBe('Rate today 2 of 5')
    })

    it('starts unrated, with no clear control on the card', () => {
      renderPrompt()
      expect(chosenRating()).toBeNull()
      expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
    })

    it('saves a tap at once for the reflection’s date and says so', async () => {
      renderPrompt()
      await tapRating(4)
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 4 })
      expect(chosenRating()).toBe('Rate today 4 of 5')
      expect(screen.getByText('Rating saved.').closest('[aria-live]')).toHaveAttribute(
        'aria-live',
        'polite',
      )
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    })

    it('edits the same day’s rating with another tap', async () => {
      renderPrompt(false, 2)
      await tapRating(5)
      expect(setRatingMock).toHaveBeenCalledWith({ date: DATE, rating: 5 })
      expect(chosenRating()).toBe('Rate today 5 of 5')
    })

    it('shows the tap at once and marks the group busy while it saves', async () => {
      let resolveSave: (value: unknown) => void = () => {}
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
      renderPrompt()
      await tapRating(3)
      expect(chosenRating()).toBe('Rate today 3 of 5')
      expect(ratingGroup()).toHaveAttribute('aria-busy', 'true')
      // A second tap while the first is in flight is ignored, so writes never race.
      await tapRating(1)
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(chosenRating()).toBe('Rate today 3 of 5')
      await act(async () => resolveSave({ data: { date: DATE, rating: 3 } }))
      expect(ratingGroup()).toHaveAttribute('aria-busy', 'false')
      expect(screen.getByText('Rating saved.')).toBeInTheDocument()
    })

    it('puts the old rating back and shows the server’s refusal', async () => {
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      renderPrompt(false, 2)
      await tapRating(5)
      expect(chosenRating()).toBe('Rate today 2 of 5')
      expect(screen.getByRole('alert')).toHaveTextContent('Too many requests')
      expect(screen.queryByText('Rating saved.')).toBeNull()
    })

    it('reads a thrown or non-text failure as "Failed to save rating"', async () => {
      setRatingMock.mockRejectedValueOnce(new Error('fetch failed'))
      renderPrompt()
      await tapRating(4)
      expect(chosenRating()).toBeNull()
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to save rating')
      setRatingMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
      await tapRating(4)
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to save rating')
    })

    it('clears a shown error once a later tap saves', async () => {
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      renderPrompt()
      await tapRating(4)
      await tapRating(4)
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
      expect(chosenRating()).toBe('Rate today 4 of 5')
    })

    it('shows a revalidated rating once the server sends a new one', async () => {
      const { rerender } = renderPrompt(false, 2)
      await tapRating(4)
      rerender(prompt(false, 1))
      expect(chosenRating()).toBe('Rate today 1 of 5')
    })

    // #239: the card picks a rating the way DayRatingEditor does (one shared
    // implementation): a rating changed elsewhere drops the tap and its status,
    // its own revalidated save keeps both, and a write in flight is judged
    // only once it lands.
    it('yields to a rating changed elsewhere, dropping "Rating saved."', async () => {
      const { rerender } = renderPrompt(false, 2)
      await tapRating(4)
      rerender(prompt(false, 4)) // its own save, revalidated
      expect(chosenRating()).toBe('Rate today 4 of 5')
      expect(screen.getByText('Rating saved.')).toBeInTheDocument()
      rerender(prompt(false, 5)) // changed on the Today card
      expect(chosenRating()).toBe('Rate today 5 of 5')
      expect(screen.queryByText('Rating saved.')).toBeNull()
    })

    it('holds its tap while the save is in flight, then yields once it lands', async () => {
      let resolveSave: (value: unknown) => void = () => {}
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
      const { rerender } = renderPrompt()
      await tapRating(4)
      rerender(prompt(false, 1)) // an outside change mid-flight
      expect(chosenRating()).toBe('Rate today 4 of 5')
      await act(async () => resolveSave({ data: { date: DATE, rating: 4 } }))
      expect(chosenRating()).toBe('Rate today 1 of 5')
      expect(screen.queryByText('Rating saved.')).toBeNull()
    })

    it('wraps the rating onto its own full-width row, so the card fits 375 px', () => {
      renderPrompt()
      expect(card()).toHaveClass('flex-wrap')
      expect(ratingGroup().closest('[data-slot="rating-pick"]')).toHaveClass('basis-full')
    })

    it('has no axe violations with a rating chosen', async () => {
      vi.useRealTimers()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(EVENING))
      const { container } = render(<main>{prompt(false, 4)}</main>)
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(container)).toHaveNoViolations()
      }
    })
  })

  describe('day note (private, beside the rating)', () => {
    const NOTE = 'Slept badly, long walk helped'
    const NOTE_LABEL = 'Note for today (optional)'

    function noteBox(): HTMLTextAreaElement {
      return screen.getByRole('textbox', { name: NOTE_LABEL })
    }

    function saveNote(): HTMLElement {
      return screen.getByRole('button', { name: 'Save note' })
    }

    async function pressSaveNote(): Promise<void> {
      await act(async () => {
        fireEvent.click(saveNote())
      })
    }

    it('shows the day’s saved note beside its rating', () => {
      render(prompt(false, 4, NOTE))
      expect(noteBox()).toHaveValue(NOTE)
    })

    it('has no note field until the day has a rating, then offers it', async () => {
      renderPrompt()
      expect(screen.queryByRole('textbox', { name: NOTE_LABEL })).toBeNull()
      await tapRating(3)
      expect(noteBox()).toHaveValue('')
    })

    // The card saves a tap at once, so its note needs no second step: the field
    // and "Save note" are there as soon as the tap is, carrying the tapped rating.
    it('offers "Save note" right after a tap, and it carries the tapped rating', async () => {
      renderPrompt()
      await tapRating(3)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 3,
        note: NOTE,
        expectedRating: 3,
      })
    })

    it('saves the note with the shown rating and says so politely', async () => {
      render(prompt(false, 4))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 4,
        note: NOTE,
        expectedRating: 4,
      })
      expect(screen.getByText('Note saved.').closest('[aria-live]')).toHaveAttribute(
        'aria-live',
        'polite',
      )
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    })

    it('drops "Note saved." once the text is edited again', async () => {
      render(prompt(false, 4))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(screen.getByText('Note saved.')).toBeInTheDocument()
      fireEvent.change(noteBox(), { target: { value: `${NOTE}!` } })
      expect(screen.queryByText('Note saved.')).toBeNull()
    })

    it('shows a failed note save in the card’s alert, cleared by the next save', async () => {
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(prompt(false, 4))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(screen.getByRole('alert')).toHaveTextContent('Too many requests')
      expect(screen.queryByText('Note saved.')).toBeNull()
      expect(noteBox()).toHaveValue(NOTE)
      await pressSaveNote()
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    })

    it('ignores a rating tap while a note save is in flight, and marks the group busy', async () => {
      let land: (value: unknown) => void = () => {}
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
      render(prompt(false, 4))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(ratingGroup()).toHaveAttribute('aria-busy', 'true')
      await tapRating(1)
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(chosenRating()).toBe('Rate today 4 of 5')
      await act(async () => land({ data: { date: DATE, rating: 4 } }))
      expect(ratingGroup()).toHaveAttribute('aria-busy', 'false')
      await tapRating(1)
      expect(setRatingMock).toHaveBeenLastCalledWith({ date: DATE, rating: 1 })
      expect(screen.queryByText('Note saved.')).toBeNull()
      expect(screen.getByText('Rating saved.')).toBeInTheDocument()
    })

    it('holds "Save note" while a rating tap is saving', async () => {
      let land: (value: unknown) => void = () => {}
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
      render(prompt(false, 4))
      await tapRating(2)
      expect(saveNote()).toHaveAttribute('aria-disabled', 'true')
      expect(saveNote()).not.toHaveAttribute('disabled')
      saveNote().focus()
      await pressSaveNote()
      expect(saveNote()).toHaveFocus()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => land({ data: { date: DATE, rating: 2 } }))
      expect(saveNote()).toHaveAttribute('aria-disabled', 'false')
    })

    it('saves unsaved note text when the card is dismissed', () => {
      render(prompt(false, 4))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      fireEvent.click(
        screen.getByRole('button', { name: 'Dismiss the check-in reminder for today' }),
      )
      expect(card()).toBeNull()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: DATE,
        rating: 4,
        note: NOTE,
        expectedRating: 4,
        noteFrom: null,
      })
    })

    // The card shows a tap before the server took it: dismissing then must not
    // write a rating the server refused.
    it('saves dismissed text with the rating held before a refused tap', async () => {
      let land: (value: unknown) => void = () => {}
      setRatingMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
      render(prompt(false, 4))
      await tapRating(2)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      fireEvent.click(dismissButton())
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => land({ error: 'Too many requests' }))
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: DATE,
        rating: 4,
        note: NOTE,
        expectedRating: 4,
        noteFrom: null,
      })
    })

    it('takes a note stored elsewhere, but never over typed text', () => {
      const { rerender } = render(prompt(false, 4, NOTE))
      rerender(prompt(false, 4, 'Theirs'))
      expect(noteBox()).toHaveValue('Theirs')
      fireEvent.change(noteBox(), { target: { value: 'Mine' } })
      rerender(prompt(false, 5, 'Newer'))
      expect(noteBox()).toHaveValue('Mine')
    })

    it('has no axe violations with a note, in either theme', async () => {
      vi.useRealTimers()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(EVENING))
      const { container } = render(<main>{prompt(false, 4, NOTE)}</main>)
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(container)).toHaveNoViolations()
      }
    })
  })
})

describe('CheckInPrompt: two accounts in one browser', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date(EVENING))
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not hide the card from user B after user A dismissed it', () => {
    const a = render(prompt())
    fireEvent.click(dismissButton())
    a.unmount()

    render(prompt(false, null, null, 'user-b'))
    expect(card()).not.toBeNull()
  })

  it("keeps user A's dismissal for today when user B dismisses too", () => {
    const a = render(prompt())
    fireEvent.click(dismissButton())
    a.unmount()
    const b = render(prompt(false, null, null, 'user-b'))
    fireEvent.click(dismissButton())
    b.unmount()

    render(prompt())
    expect(card()).toBeNull()
  })
})

describe('CheckInPrompt — dismiss tooltip', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(EVENING))
    window.localStorage.clear()
  })
  afterEach(() => vi.useRealTimers())

  it('says "Dismiss" on keyboard focus', () => {
    renderPrompt()
    act(() => dismissButton().focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent(/^Dismiss$/)
  })
})
