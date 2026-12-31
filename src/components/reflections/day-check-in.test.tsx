import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NO_TOKENS_ERROR,
  buildReflectionPrompt,
  type DayReflection,
  type DayReflectionEvent,
} from '@/lib/day-check-in'
import type { DayRating } from '@/lib/day-rating'
import { UNSURE_SAVE } from '@/components/forms/unsure-save'
import { DayCheckIn, type DayCheckInProps } from './day-check-in'
import { STALE_DATE_ERROR } from '@/lib/day-rating'
import { checkInMeasureFields } from '@/lib/goals/check-in-measures'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { DAY_EVENTS_OPEN_STORAGE_KEY } from '@/hooks/use-day-events-open'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const pushMock = vi.hoisted(() => vi.fn())
const refreshMock = vi.hoisted(() => vi.fn())
const saveMock = vi.hoisted(() => vi.fn())
const startMock = vi.hoisted(() => vi.fn())
const setRatingMock = vi.hoisted(() => vi.fn())
const clearRatingMock = vi.hoisted(() => vi.fn())
const logMeasuresMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
}))
vi.mock('@/server/actions/day-reflection', () => ({
  saveDayCheckInChanges: (input: unknown) => saveMock(input),
  startReflectionChat: () => startMock(),
}))
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => setRatingMock(input),
  clearDayRating: (input: unknown) => clearRatingMock(input),
}))
vi.mock('@/server/actions/check-in-measures', () => ({
  logCheckInMeasures: (input: unknown) => logMeasuresMock(input),
}))

const WALK_ID = '11111111-1111-4111-8111-111111111111'
const READ_ID = '22222222-2222-4222-8222-222222222222'
const GYM_ID = '33333333-3333-4333-8333-333333333333'

function event(overrides: Partial<DayReflectionEvent> & { id: string }): DayReflectionEvent {
  return {
    title: 'Event',
    timeLabel: '9:00 AM',
    answer: null,
    note: '',
    checkedIn: false,
    sessionCheckIn: false,
    ...overrides,
  }
}

const WALK = event({ id: WALK_ID, title: 'Walk', timeLabel: '8:00 AM' })
const READ = event({ id: READ_ID, title: 'Read', timeLabel: '9:30 PM' })
const GYM = event({
  id: GYM_ID,
  title: 'Gym',
  timeLabel: '6:00 PM',
  answer: 'did',
  checkedIn: true,
  sessionCheckIn: true,
})

function reflection(
  events: readonly DayReflectionEvent[],
  rating: DayRating | null = null,
  date = '2026-12-07',
): DayReflection {
  return { dayLabel: 'Monday, December 7', date, rating, events }
}

function renderDay(
  events: readonly DayReflectionEvent[] = [WALK, READ, GYM],
  canTalkToCy = false,
): ReturnType<typeof render> {
  return render(<DayCheckIn reflection={reflection(events)} canTalkToCy={canTalkToCy} />)
}

function choice(title: string, label: 'Did' | "Didn't"): HTMLElement {
  const group = screen.getByRole('radiogroup', { name: `Did you do it? ${title}` })
  return within(group).getByRole('radio', { name: label })
}

function rate(rating: DayRating): void {
  fireEvent.click(screen.getByRole('radio', { name: `Rate today ${rating} of 5` }))
}

function chosenRating(): string | null {
  const group = screen.getByRole('radiogroup', { name: 'How was today?' })
  const chosen = within(group)
    .getAllByRole('radio')
    .find((radio) => radio.getAttribute('aria-checked') === 'true')
  return chosen?.getAttribute('aria-label') ?? null
}

async function pressSave(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
  })
}

function status(): HTMLElement {
  return screen.getByText(/^(Saved\.|Not saved yet\.|Saving…)$/).closest('[aria-live]')!
}

function alertText(): string {
  return screen.getByRole('alert').textContent ?? ''
}

// The Did / Didn't list starts collapsed (#800); every suite below drives the rows,
// so it starts from a browser that remembers the list expanded.
beforeEach(() => {
  window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
})

describe('DayCheckIn', () => {
  beforeEach(() => {
    pushMock.mockReset()
    saveMock.mockReset().mockResolvedValue({ data: { savedAt: '2026-12-07T20:00:00.000Z' } })
    startMock.mockReset().mockResolvedValue({ data: { id: 'conv-9' } })
    setRatingMock.mockReset().mockResolvedValue({ data: { date: '2026-12-07', rating: 4 } })
    clearRatingMock.mockReset().mockResolvedValue({ data: { date: '2026-12-07' } })
  })

  it('heads the section "Today · <day>" as an h2 that names it', () => {
    renderDay()
    const heading = screen.getByRole('heading', { level: 2, name: 'Today · Monday, December 7' })
    expect(screen.getByRole('region', { name: 'Today · Monday, December 7' })).toContainElement(
      heading,
    )
  })

  it('lists one row per event with its title and time', () => {
    renderDay()
    const rows = within(screen.getByRole('list')).getAllByRole('listitem')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toHaveTextContent('Walk')
    expect(rows[0]).toHaveTextContent('8:00 AM')
    expect(rows[2]).toHaveTextContent('Gym')
    expect(rows[2]).toHaveTextContent('6:00 PM')
  })

  it('offers Did / Didn’t as a radio group per editable event, none chosen yet', () => {
    renderDay()
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'false')
    expect(choice('Walk', "Didn't")).toHaveAttribute('aria-checked', 'false')
    expect(choice('Read', 'Did')).toBeInTheDocument()
  })

  it('shows a saved answer as chosen, and a chosen answer never un-presses', () => {
    renderDay([{ ...WALK, answer: 'didnt', checkedIn: true }])
    expect(choice('Walk', "Didn't")).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(choice('Walk', "Didn't"))
    expect(choice('Walk', "Didn't")).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(choice('Walk', 'Did'))
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'true')
  })

  it('shows a session check-in read-only, with a link to its session', () => {
    renderDay()
    expect(screen.queryByRole('radiogroup', { name: 'Did you do it? Gym' })).toBeNull()
    const row = within(screen.getByRole('list')).getAllByRole('listitem')[2]!
    expect(row).toHaveTextContent('Did it')
    expect(within(row).getByRole('link', { name: /session check-in/i })).toHaveAttribute(
      'href',
      `/sessions/${GYM_ID}`,
    )
    expect(screen.queryByRole('button', { name: /note, gym/i })).toBeNull()
  })

  it('reads a skipped session check-in as "Didn’t"', () => {
    renderDay([{ ...GYM, answer: 'didnt' }])
    expect(screen.getByRole('listitem')).toHaveTextContent("Didn't")
  })

  it('keeps the note behind a disclosure with a 500-character textarea', () => {
    renderDay()
    const toggle = screen.getByRole('button', { name: 'Add a note, Walk' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('Note, Walk')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const note = screen.getByLabelText('Note, Walk')
    expect(note.tagName).toBe('TEXTAREA')
    // Exactly "Note, Walk": an sr-only span in the label reads as "Note , Walk".
    expect(note).toHaveAccessibleName('Note, Walk')
    expect(note).toHaveAttribute('maxLength', '500')
  })

  it('opens the note of an event that already has one', () => {
    renderDay([{ ...WALK, answer: 'did', note: 'Felt good', checkedIn: true }])
    expect(screen.getByRole('button', { name: 'Edit note, Walk' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(screen.getByLabelText('Note, Walk')).toHaveValue('Felt good')
  })

  it('reads "Not saved yet." until something is saved, and "Saved." for a stored day', () => {
    const { unmount } = renderDay()
    expect(status()).toHaveTextContent('Not saved yet.')
    unmount()
    renderDay([{ ...WALK, answer: 'did', checkedIn: true }, READ])
    expect(status()).toHaveTextContent('Saved.')
  })

  it('reads "Not saved yet." again after an edit to a saved day', () => {
    renderDay([{ ...WALK, answer: 'did', checkedIn: true }])
    fireEvent.click(choice('Walk', "Didn't"))
    expect(status()).toHaveTextContent('Not saved yet.')
  })

  it('treats a note that differs only by surrounding spaces as unchanged', () => {
    renderDay([{ ...WALK, answer: 'did', note: 'Felt good', checkedIn: true }])
    fireEvent.change(screen.getByLabelText('Note, Walk'), { target: { value: ' Felt good ' } })
    expect(status()).toHaveTextContent('Saved.')
  })

  it('saves every answered editable event with its note, then reads "Saved."', async () => {
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(screen.getByRole('button', { name: 'Add a note, Walk' }))
    fireEvent.change(screen.getByLabelText('Note, Walk'), { target: { value: 'Around the park' } })
    fireEvent.click(choice('Read', "Didn't"))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [
        { eventId: WALK_ID, answer: 'did', note: 'Around the park' },
        { eventId: READ_ID, answer: 'didnt' },
      ],
    })
    expect(status()).toHaveTextContent('Saved.')
    expect(alertText()).toBe('')
  })

  it('leaves unanswered events out of the save', async () => {
    renderDay()
    fireEvent.click(choice('Read', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: READ_ID, answer: 'did' }],
    })
  })

  it('reads "Saving…" while the save is in flight and ignores a second press', async () => {
    let resolveSave: (value: unknown) => void = () => {}
    saveMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await act(async () => {
      fireEvent.click(save)
    })
    expect(status()).toHaveTextContent('Saving…')
    expect(save).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(save)
    expect(saveMock).toHaveBeenCalledTimes(1)
    await act(async () => resolveSave({ data: { savedAt: 'now' } }))
    expect(status()).toHaveTextContent('Saved.')
  })

  it('refuses to save with nothing answered or rated, without calling the server', async () => {
    renderDay()
    await pressSave()
    expect(saveMock).not.toHaveBeenCalled()
    expect(setRatingMock).not.toHaveBeenCalled()
    expect(alertText()).toBe("Rate today, or choose Did or Didn't for an event.")
  })

  it('refuses a note on an unanswered event, naming it', async () => {
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(screen.getByRole('button', { name: 'Add a note, Read' }))
    fireEvent.change(screen.getByLabelText('Note, Read'), { target: { value: 'Too tired' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(alertText()).toBe("Choose Did or Didn't for “Read” to keep its note.")
  })

  it('shows a server error message in the alert and stays unsaved', async () => {
    saveMock.mockResolvedValueOnce({ error: 'Event not found' })
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(alertText()).toBe('Event not found')
    expect(status()).toHaveTextContent('Not saved yet.')
  })

  it('falls back to a generic message for a non-text error', async () => {
    saveMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(alertText()).toBe('Failed to save check-in')
  })

  it('clears a shown error once a later save succeeds', async () => {
    saveMock.mockResolvedValueOnce({ error: 'Too many requests' })
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await act(async () => fireEvent.click(save))
    expect(alertText()).toBe('Too many requests')
    await act(async () => fireEvent.click(save))
    expect(alertText()).toBe('')
  })

  it('keeps the alert mounted (empty) before any error', () => {
    renderDay()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  // Deliberately changed for day ratings (cybond-specs#34): an empty day can
  // still be rated, so Save and its status now show with no events.
  it('shows one muted line, the rating and Save when nothing is on the calendar today', () => {
    renderDay([])
    expect(screen.getByText('Nothing on your calendar today.')).toHaveClass('text-muted-foreground')
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByRole('radiogroup', { name: 'How was today?' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save check-in' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Not saved yet.')
  })

  it('asks for a rating when an empty day is saved unrated', async () => {
    renderDay([])
    await pressSave()
    expect(setRatingMock).not.toHaveBeenCalled()
    expect(alertText()).toBe('Choose a rating for today.')
  })

  it('shows and saves an event that arrives after mount, without throwing', async () => {
    const { rerender } = renderDay([WALK])
    rerender(<DayCheckIn reflection={reflection([WALK, READ])} canTalkToCy={false} />)
    expect(choice('Read', 'Did')).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(choice('Read', 'Did'))
    expect(choice('Read', 'Did')).toHaveAttribute('aria-checked', 'true')
    expect(status()).toHaveTextContent('Not saved yet.')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: READ_ID, answer: 'did' }],
    })
    expect(status()).toHaveTextContent('Saved.')
  })

  it('treats a late-arriving answered event as already saved', () => {
    const { rerender } = renderDay([WALK])
    rerender(
      <DayCheckIn
        reflection={reflection([WALK, { ...READ, answer: 'did', checkedIn: true }])}
        canTalkToCy={false}
      />,
    )
    expect(choice('Read', 'Did')).toHaveAttribute('aria-checked', 'true')
    expect(status()).toHaveTextContent('Saved.')
  })

  it('shows a revalidated server answer on an untouched row and reads "Saved."', () => {
    const { rerender } = renderDay([WALK, READ])
    rerender(
      <DayCheckIn
        reflection={reflection([{ ...WALK, answer: 'didnt', note: 'x', checkedIn: true }, READ])}
        canTalkToCy={false}
      />,
    )
    expect(choice('Walk', "Didn't")).toHaveAttribute('aria-checked', 'true')
    expect(status()).toHaveTextContent('Saved.')
  })

  it('never sends an unanswered draft over a row answered elsewhere', async () => {
    const { rerender } = renderDay([WALK, READ])
    // A note typed and deleted leaves an unanswered draft for Walk behind.
    fireEvent.click(screen.getByRole('button', { name: 'Add a note, Walk' }))
    const walkNote = screen.getByRole('textbox', { name: 'Note, Walk' })
    fireEvent.change(walkNote, { target: { value: 'maybe' } })
    fireEvent.change(walkNote, { target: { value: '' } })
    // Walk is then answered somewhere else (another tab, its session page).
    rerender(
      <DayCheckIn
        reflection={reflection([{ ...WALK, answer: 'did', checkedIn: true }, READ])}
        canTalkToCy={false}
      />,
    )
    fireEvent.click(choice('Read', "Didn't"))
    await pressSave()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: READ_ID, answer: 'didnt' }],
    })
    expect(alertText()).toBe('')
  })

  it('never sends a stale or untouched row when props changed under the user', async () => {
    const walkDid = { ...WALK, answer: 'did', checkedIn: true } as const
    const { rerender } = renderDay([walkDid, READ])
    fireEvent.click(choice('Read', 'Did'))
    rerender(
      <DayCheckIn
        reflection={reflection([{ ...walkDid, answer: 'didnt', note: 'other tab' }, READ])}
        canTalkToCy={false}
      />,
    )
    expect(choice('Walk', "Didn't")).toHaveAttribute('aria-checked', 'true')
    expect(status()).toHaveTextContent('Not saved yet.')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: READ_ID, answer: 'did' }],
    })
    expect(status()).toHaveTextContent('Saved.')
  })

  describe('a part put back to what is stored', () => {
    const slow: DayReflectionEvent = { ...WALK, answer: 'did', note: 'Slow', checkedIn: true }
    const day = (row: DayReflectionEvent): React.JSX.Element => (
      <DayCheckIn reflection={reflection([row])} canTalkToCy={false} />
    )
    const noteBox = (): HTMLElement => screen.getByLabelText('Note, Walk')
    const typeNote = (value: string): void => {
      fireEvent.change(noteBox(), { target: { value } })
    }

    it('shows what is stored and is not sent: a note', async () => {
      const { rerender } = render(day(slow))
      typeNote('Slow!')
      typeNote('Slow')
      rerender(day({ ...slow, note: 'Newer' }))
      expect(noteBox()).toHaveValue('Newer')
      await pressSave()
      expect(saveMock).not.toHaveBeenCalled()
      expect(alertText()).toBe('Nothing new to save.')
    })

    it('typed over a newer note is a change from what is stored now, and is sent', async () => {
      const { rerender } = render(day(slow))
      typeNote('Slow!')
      rerender(day({ ...slow, note: 'Newer' }))
      typeNote('Slow')
      expect(noteBox()).toHaveValue('Slow')
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, note: 'Slow' }] })
    })

    it('shows what is stored and is not sent: an answer', async () => {
      const { rerender } = render(day(slow))
      fireEvent.click(choice('Walk', "Didn't"))
      fireEvent.click(choice('Walk', 'Did'))
      rerender(day({ ...slow, answer: 'didnt' }))
      expect(choice('Walk', "Didn't")).toBeChecked()
      await pressSave()
      expect(saveMock).not.toHaveBeenCalled()
    })

    it('sends an answer tapped back over one that changed elsewhere meanwhile', async () => {
      const { rerender } = render(day(slow))
      fireEvent.click(choice('Walk', "Didn't"))
      rerender(day({ ...slow, answer: 'didnt' }))
      fireEvent.click(choice('Walk', 'Did'))
      expect(choice('Walk', 'Did')).toBeChecked()
      await pressSave()
      expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, answer: 'did' }] })
    })

    it('does not send a note whose only change is a space around it', async () => {
      const { rerender } = render(day(slow))
      typeNote('Slow ')
      rerender(day({ ...slow, note: 'Newer' }))
      await pressSave()
      expect(saveMock).not.toHaveBeenCalled()
    })

    it('begins again from what is shown after being put back', async () => {
      const { rerender } = render(day(slow))
      typeNote('Slow!')
      typeNote('Slow')
      rerender(day({ ...slow, note: 'Newer' }))
      typeNote('Newer?')
      typeNote('Newer')
      rerender(day({ ...slow, note: 'Newest' }))
      expect(noteBox()).toHaveValue('Newest')
      await pressSave()
      expect(saveMock).not.toHaveBeenCalled()
    })

    it('keeps a typed trailing space: parts are compared exactly', () => {
      render(day(slow))
      typeNote('Slow ')
      expect(noteBox()).toHaveValue('Slow ')
    })

    it('is sent when it was saved on this page since, before the props refresh', async () => {
      render(day(slow))
      typeNote('Slow!')
      await pressSave()
      typeNote('Slow')
      expect(noteBox()).toHaveValue('Slow')
      await pressSave()
      expect(saveMock).toHaveBeenLastCalledWith({ entries: [{ eventId: WALK_ID, note: 'Slow' }] })
    })

    it('is sent when put back while the save of the edit is in flight', async () => {
      let resolveSave: (value: unknown) => void = () => {}
      saveMock.mockImplementationOnce(() => new Promise((resolve) => (resolveSave = resolve)))
      render(day(slow))
      typeNote('Slow!')
      await pressSave()
      typeNote('Slow')
      await act(async () => resolveSave({ data: { savedAt: 'now' } }))
      expect(noteBox()).toHaveValue('Slow')
      await pressSave()
      expect(saveMock).toHaveBeenLastCalledWith({ entries: [{ eventId: WALK_ID, note: 'Slow' }] })
    })

    it('sends nothing when an answer and then a note were saved before the props refresh', async () => {
      render(day(slow))
      fireEvent.click(choice('Walk', "Didn't"))
      await pressSave()
      typeNote('Slower')
      await pressSave()
      await pressSave()
      expect(saveMock.mock.calls).toEqual([
        [{ entries: [{ eventId: WALK_ID, answer: 'didnt' }] }],
        [{ entries: [{ eventId: WALK_ID, note: 'Slower' }] }],
      ])
    })
  })

  it('keeps an unsaved edit while another row changes on the server', async () => {
    const { rerender } = renderDay([WALK, READ])
    fireEvent.click(choice('Walk', 'Did'))
    rerender(
      <DayCheckIn
        reflection={reflection([WALK, { ...READ, answer: 'didnt', checkedIn: true }])}
        canTalkToCy={false}
      />,
    )
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'true')
    expect(choice('Read', "Didn't")).toHaveAttribute('aria-checked', 'true')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: WALK_ID, answer: 'did' }],
    })
  })

  it('does not throw or send an event that disappears after an edit', async () => {
    const { rerender } = renderDay([WALK, READ])
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', 'Did'))
    rerender(<DayCheckIn reflection={reflection([READ])} canTalkToCy={false} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: READ_ID, answer: 'did' }],
    })
  })

  it('sends nothing when the user pressed Save without editing', async () => {
    renderDay([{ ...WALK, answer: 'did', checkedIn: true }])
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(alertText()).toBe('Nothing new to save.')
  })

  it('says nothing new to save after an edit is reverted', async () => {
    renderDay([{ ...WALK, answer: 'did', checkedIn: true }])
    fireEvent.click(choice('Walk', "Didn't"))
    fireEvent.click(choice('Walk', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(alertText()).toBe('Nothing new to save.')
  })

  it('shows a thrown save as a failure, keeps drafts and sends nothing more', async () => {
    saveMock.mockRejectedValueOnce(new Error('fetch failed'))
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await act(async () => {
      fireEvent.click(save)
    })
    expect(alertText()).toContain(UNSURE_SAVE)
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'true')
    await act(async () => {
      fireEvent.click(save)
    })
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it('shows only the reload notice for a chat start from an older build (cybond-specs#49)', async () => {
    toastErrorMock.mockReset()
    startMock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
    renderDay([], true)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything())
    expect(alertText()).toBe('')
    expect(pushMock).not.toHaveBeenCalled()
  })

  it('shows a thrown chat start as a failure and allows a retry', async () => {
    startMock.mockRejectedValueOnce(new Error('fetch failed'))
    renderDay([], true)
    const talk = screen.getByRole('button', { name: 'Talk it through with Cy' })
    await act(async () => {
      fireEvent.click(talk)
    })
    expect(alertText()).toBe('Could not start the chat. Try again.')
    expect(pushMock).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(talk)
    })
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
  })

  // Deliberately changed for day ratings: a day of only session rows can still
  // be rated, so it now has Save and a status.
  it('shows Save and its status for a day of only session rows, for the rating', async () => {
    renderDay([GYM])
    expect(status()).toHaveTextContent('Not saved yet.')
    rate(2)
    await pressSave()
    expect(saveMock).not.toHaveBeenCalled()
    expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 2 })
    expect(status()).toHaveTextContent('Saved.')
  })

  it('shows no answer for a session row whose answer is unknown', () => {
    renderDay([{ ...GYM, answer: null, checkedIn: false }])
    const row = within(screen.getByRole('list')).getAllByRole('listitem')[0]!
    expect(row).not.toHaveTextContent("Didn't")
    expect(row).not.toHaveTextContent('Did it')
    expect(within(row).getByRole('link', { name: /session check-in/i })).toBeInTheDocument()
  })

  it('hides "Talk it through with Cy" without a token', () => {
    renderDay()
    expect(screen.queryByRole('button', { name: 'Talk it through with Cy' })).toBeNull()
  })

  it('starts the reflection chat and opens it seeded with the day', async () => {
    renderDay([{ ...WALK, answer: 'did', checkedIn: true }], true)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(startMock).toHaveBeenCalledTimes(1)
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
  })

  it('offers Cy on an empty day too', async () => {
    renderDay([], true)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
  })

  it('saves unsaved changes before starting the chat', async () => {
    renderDay(undefined, true)
    fireEvent.click(choice('Walk', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(saveMock.mock.invocationCallOrder[0]).toBeLessThan(
      startMock.mock.invocationCallOrder[0]!,
    )
    expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
  })

  it('does not start the chat when that save fails', async () => {
    saveMock.mockResolvedValueOnce({ error: 'Failed to save check-in' })
    renderDay(undefined, true)
    fireEvent.click(choice('Walk', 'Did'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(startMock).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(alertText()).toContain(UNSURE_SAVE)
  })

  it('explains running out of tokens when the chat is refused for it', async () => {
    startMock.mockResolvedValueOnce({ error: NO_TOKENS_ERROR })
    renderDay([], true)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
    })
    expect(pushMock).not.toHaveBeenCalled()
    expect(alertText()).toBe('You are out of tokens, so Cy cannot chat right now.')
  })

  it('passes any other chat refusal through', async () => {
    startMock.mockResolvedValueOnce({ error: 'Too many requests' })
    renderDay([], true)
    const talk = screen.getByRole('button', { name: 'Talk it through with Cy' })
    await act(async () => {
      fireEvent.click(talk)
    })
    expect(alertText()).toBe('Too many requests')
  })

  it('ignores a second Cy press while the first is in flight', async () => {
    let resolveStart: (value: unknown) => void = () => {}
    startMock.mockImplementationOnce(() => new Promise((resolve) => (resolveStart = resolve)))
    renderDay([], true)
    const talk = screen.getByRole('button', { name: 'Talk it through with Cy' })
    await act(async () => {
      fireEvent.click(talk)
    })
    expect(talk).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(talk)
    expect(startMock).toHaveBeenCalledTimes(1)
    await act(async () => resolveStart({ data: { id: 'conv-9' } }))
    expect(pushMock).toHaveBeenCalledTimes(1)
  })

  it('has no axe violations in either theme, notes open', async () => {
    renderDay([{ ...WALK, answer: 'did', note: 'Felt good', checkedIn: true }, READ, GYM], true)
    fireEvent.click(screen.getByRole('button', { name: 'Add a note, Read' }))
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })

  describe('day rating (cybond-specs#34)', () => {
    function renderRated(
      events: readonly DayReflectionEvent[],
      rating: DayRating | null,
      canTalkToCy = false,
    ): ReturnType<typeof render> {
      return render(
        <DayCheckIn reflection={reflection(events, rating)} canTalkToCy={canTalkToCy} />,
      )
    }

    it('offers a "How was today?" rating, unrated by default', () => {
      renderDay()
      expect(screen.getByText('How was today?')).toBeVisible()
      expect(chosenRating()).toBeNull()
      expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
    })

    it('shows today’s saved rating as chosen and reads "Saved."', () => {
      renderRated([], 3)
      expect(chosenRating()).toBe('Rate today 3 of 5')
      expect(status()).toHaveTextContent('Saved.')
    })

    it('keeps a tapped rating as a draft until Save', () => {
      renderRated([], 3)
      rate(5)
      expect(chosenRating()).toBe('Rate today 5 of 5')
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(status()).toHaveTextContent('Not saved yet.')
    })

    it('saves the rating for the reflection’s date alongside the check-in', async () => {
      renderDay()
      fireEvent.click(choice('Walk', 'Did'))
      rate(4)
      await pressSave()
      expect(saveMock).toHaveBeenCalledWith({
        entries: [{ eventId: WALK_ID, answer: 'did' }],
      })
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 4 })
      expect(clearRatingMock).not.toHaveBeenCalled()
      expect(status()).toHaveTextContent('Saved.')
      expect(alertText()).toBe('')
    })

    it('saves a rating alone, without a check-in write', async () => {
      renderDay()
      rate(1)
      await pressSave()
      expect(saveMock).not.toHaveBeenCalled()
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 1 })
      expect(status()).toHaveTextContent('Saved.')
    })

    it('edits the same day’s rating', async () => {
      renderRated([WALK], 2)
      rate(4)
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 4 })
      rate(5)
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(setRatingMock).toHaveBeenLastCalledWith({ date: '2026-12-07', rating: 5 })
      expect(status()).toHaveTextContent('Saved.')
    })

    it('sends no rating write when the rating did not change', async () => {
      renderRated([WALK], 3)
      fireEvent.click(choice('Walk', "Didn't"))
      await pressSave()
      expect(saveMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(clearRatingMock).not.toHaveBeenCalled()
    })

    it('says nothing new to save for an untouched rated day', async () => {
      renderRated([WALK], 3)
      await pressSave()
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(alertText()).toBe('Nothing new to save.')
    })

    it('clears a saved rating through Save, then reads "Saved."', async () => {
      renderRated([], 3)
      fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
      expect(chosenRating()).toBeNull()
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(clearRatingMock).toHaveBeenCalledWith({ date: '2026-12-07' })
      expect(setRatingMock).not.toHaveBeenCalled()
      expect(status()).toHaveTextContent('Saved.')
    })

    it('shows a refused rating, keeps the draft, and resends only the rating', async () => {
      setRatingMock.mockResolvedValueOnce({ error: STALE_DATE_ERROR })
      renderDay()
      fireEvent.click(choice('Walk', 'Did'))
      rate(4)
      await pressSave()
      expect(alertText()).toBe(STALE_DATE_ERROR)
      expect(chosenRating()).toBe('Rate today 4 of 5')
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(saveMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(alertText()).toBe('')
      expect(status()).toHaveTextContent('Saved.')
    })

    it('says a thrown rating save may be stored', async () => {
      setRatingMock.mockRejectedValueOnce(new Error('fetch failed'))
      renderDay([])
      rate(2)
      await pressSave()
      expect(alertText()).toContain(UNSURE_SAVE)
    })

    it('reads a non-text clear failure as "Failed to save rating"', async () => {
      clearRatingMock.mockResolvedValueOnce({ error: { fieldErrors: {} } })
      renderRated([], 3)
      fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
      await pressSave()
      expect(alertText()).toBe('Failed to save rating')
      expect(status()).toHaveTextContent('Not saved yet.')
    })

    it('shows a revalidated rating on an untouched control', () => {
      const { rerender } = renderRated([WALK], null)
      rerender(<DayCheckIn reflection={reflection([WALK], 5)} canTalkToCy={false} />)
      expect(chosenRating()).toBe('Rate today 5 of 5')
      expect(status()).toHaveTextContent('Saved.')
    })

    // #239: a rating changed or cleared elsewhere (the calendar's evening card,
    // another tab) wins over this card's pick and its own last save, as in
    // DayRatingEditor (#235). Its own revalidated save keeps both, and nothing
    // yields while a write is in flight: it is judged once the write lands.
    describe('a rating changed elsewhere', () => {
      function day(rating: DayRating | null, note: string | null = null): React.JSX.Element {
        return (
          <DayCheckIn reflection={reflection([WALK], rating)} note={note} canTalkToCy={false} />
        )
      }

      /** A rating write that stays in flight until the returned function lands it. */
      function heldSave(): (result: unknown) => void {
        let land: (result: unknown) => void = () => undefined
        setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        return (result) => land(result)
      }

      it('yields to a rating cleared elsewhere after its own save', async () => {
        const { rerender } = render(day(null))
        rate(3)
        await pressSave()
        rerender(day(3)) // its own save, revalidated
        expect(chosenRating()).toBe('Rate today 3 of 5')
        expect(status()).toHaveTextContent('Saved.')
        rerender(day(null)) // cleared on another surface
        expect(chosenRating()).toBeNull()
        expect(screen.queryByRole('button', { name: 'Clear rating' })).toBeNull()
        expect(status()).toHaveTextContent('Saved.')
      })

      it('yields to a rating changed elsewhere after its own save, with nothing left to send', async () => {
        const { rerender } = render(day(2))
        rate(4)
        await pressSave()
        rerender(day(4))
        rerender(day(5)) // changed on the evening card
        expect(chosenRating()).toBe('Rate today 5 of 5')
        expect(status()).toHaveTextContent('Saved.')
        await pressSave()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(alertText()).toBe('Nothing new to save.')
      })

      it('drops an unsaved pick when the rating changes elsewhere', () => {
        const { rerender } = render(day(2))
        rate(5)
        expect(status()).toHaveTextContent('Not saved yet.')
        rerender(day(4))
        expect(chosenRating()).toBe('Rate today 4 of 5')
        expect(status()).toHaveTextContent('Saved.')
      })

      it('keeps its own save, and a pick made since, when that save comes back revalidated', async () => {
        const { rerender } = render(day(2))
        rate(4)
        await pressSave()
        rate(5)
        rerender(day(4)) // its own save of 4, revalidated late
        expect(chosenRating()).toBe('Rate today 5 of 5')
        expect(status()).toHaveTextContent('Not saved yet.')
        await pressSave()
        expect(setRatingMock).toHaveBeenLastCalledWith({ date: '2026-12-07', rating: 5 })
        expect(status()).toHaveTextContent('Saved.')
      })

      it('holds its pick while its save is in flight, then yields once the save lands', async () => {
        const land = heldSave()
        const { rerender } = render(day(null))
        rate(4)
        await pressSave()
        expect(status()).toHaveTextContent('Saving…')
        rerender(day(2)) // an outside change mid-flight
        expect(chosenRating()).toBe('Rate today 4 of 5')
        await act(async () => land({ data: { date: '2026-12-07', rating: 4 } }))
        expect(chosenRating()).toBe('Rate today 2 of 5')
        expect(status()).toHaveTextContent('Saved.')
      })

      it('keeps its save when its own revalidated rating arrives while the save is in flight', async () => {
        const land = heldSave()
        const { rerender } = render(day(null))
        rate(4)
        await pressSave()
        rerender(day(4)) // the revalidation renders before the save's answer is read
        await act(async () => land({ data: { date: '2026-12-07', rating: 4 } }))
        expect(chosenRating()).toBe('Rate today 4 of 5')
        expect(status()).toHaveTextContent('Saved.')
      })

      it('drops "Note saved." when the rating changes elsewhere', async () => {
        const { rerender } = render(day(4))
        fireEvent.change(screen.getByRole('textbox', { name: 'Note for today (optional)' }), {
          target: { value: 'long walk' },
        })
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
        })
        expect(screen.getByText('Note saved.')).toBeInTheDocument()
        rerender(day(4, 'long walk')) // its own note, revalidated
        expect(screen.getByText('Note saved.')).toBeInTheDocument()
        rerender(day(3, 'long walk')) // the rating changed on the evening card
        expect(chosenRating()).toBe('Rate today 3 of 5')
        expect(screen.queryByText('Note saved.')).toBeNull()
      })
    })

    it('keeps a draft rating for its own day when a read of the next day arrives', async () => {
      const { rerender } = renderRated([], 2)
      rate(5)
      rerender(<DayCheckIn reflection={reflection([], null, '2026-12-08')} canTalkToCy={false} />)
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 5 })
      // Saved, so the next day's card opens with nothing chosen.
      expect(chosenRating()).toBeNull()
    })

    it('saves an unsaved rating before starting the chat', async () => {
      renderDay([], true)
      rate(3)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
      })
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 3 })
      expect(setRatingMock.mock.invocationCallOrder[0]).toBeLessThan(
        startMock.mock.invocationCallOrder[0]!,
      )
      expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
    })

    it('has no axe violations with a rating chosen, in either theme', async () => {
      renderRated([WALK, GYM], 4, true)
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
    })
  })

  it('has no axe violations on an empty day', async () => {
    renderDay([], true)
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

// cybond-specs#39: a linked habit's row asks for its goals' values.
describe('DayCheckIn — goal values', () => {
  const DISTANCE_ID = '44444444-4444-4444-8444-444444444444'
  const PAGES_ID = '55555555-5555-4555-8555-555555555555'
  const DISTANCE = checkInMeasureFields(
    [{ id: DISTANCE_ID, name: 'Run distance', dimension: 'distance', freeUnit: null, saved: null }],
    DEFAULT_UNIT_PREFS,
  )
  const PAGES = checkInMeasureFields(
    [{ id: PAGES_ID, name: 'Pages read', dimension: 'count', freeUnit: 'pages', saved: null }],
    DEFAULT_UNIT_PREFS,
  )

  beforeEach(() => {
    saveMock.mockReset().mockResolvedValue({ data: { savedAt: '2026-12-07T20:00:00.000Z' } })
    logMeasuresMock.mockReset().mockResolvedValue({ data: { saved: 1 } })
    setRatingMock.mockReset().mockResolvedValue({ data: { date: '2026-12-07', rating: 4 } })
  })

  function renderGoals(
    events: readonly DayReflectionEvent[] = [WALK, READ, GYM],
    measureFields: DayCheckInProps['measureFields'] = { [WALK_ID]: DISTANCE, [READ_ID]: PAGES },
  ): ReturnType<typeof render> {
    return render(
      <DayCheckIn
        reflection={reflection(events)}
        canTalkToCy={false}
        measureFields={measureFields}
      />,
    )
  }

  function distance(): HTMLElement {
    return screen.getByRole('textbox', { name: 'Run distance (km), Walk' })
  }

  it('shows "For your goals" under each linked row, named for the row', () => {
    renderGoals([WALK, READ, GYM], { [WALK_ID]: DISTANCE, [GYM_ID]: PAGES })
    expect(screen.getByRole('group', { name: 'For your goals, Walk' })).toBeInTheDocument()
    expect(distance().closest('li')).toHaveTextContent('Walk')
    // Read asks for nothing; a session row is answered on its session page.
    expect(screen.queryByRole('group', { name: 'For your goals, Read' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'For your goals, Gym' })).toBeNull()
  })

  it('gives the same measure on two rows its own name and id per row', () => {
    renderGoals([WALK, READ], { [WALK_ID]: DISTANCE, [READ_ID]: DISTANCE })
    const read = screen.getByRole('textbox', { name: 'Run distance (km), Read' })
    expect(distance().id).not.toBe(read.id)
  })

  it('saves the answers, then one value write per event, and reads "Saved."', async () => {
    renderGoals()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', 'Did'))
    fireEvent.change(distance(), { target: { value: '8' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Pages read (pages), Read' }), {
      target: { value: '30' },
    })
    await pressSave()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(logMeasuresMock).toHaveBeenCalledTimes(2)
    expect(logMeasuresMock).toHaveBeenCalledWith({
      eventId: WALK_ID,
      entries: [{ measureId: DISTANCE_ID, value: 8, unit: 'km' }],
    })
    expect(logMeasuresMock).toHaveBeenCalledWith({
      eventId: READ_ID,
      entries: [{ measureId: PAGES_ID, value: 30 }],
    })
    // The values need the check-in's row, so they go after it.
    expect(saveMock.mock.invocationCallOrder[0]).toBeLessThan(
      logMeasuresMock.mock.invocationCallOrder[0]!,
    )
    expect(status()).toHaveTextContent('Saved.')
    expect(alertText()).toBe('')
  })

  it('refuses a value on an unanswered row, naming it, without calling the server', async () => {
    renderGoals()
    fireEvent.change(distance(), { target: { value: '8' } })
    await pressSave()
    expect(alertText()).toBe("Choose Did or Didn't for “Walk” to log its goal values.")
    expect(distance()).toHaveAttribute('aria-invalid', 'true')
    expect(distance()).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    expect(saveMock).not.toHaveBeenCalled()
    expect(logMeasuresMock).not.toHaveBeenCalled()
  })

  // #249 ruling: a value hangs off the check-in, not the answer, so a
  // "Didn't" row logs its values like a "Did" row (docs/agents/goals.md).
  it('logs the values of a row answered Didn’t, like a Did row', async () => {
    renderGoals()
    fireEvent.click(choice('Walk', "Didn't"))
    fireEvent.change(distance(), { target: { value: '3' } })
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: WALK_ID, answer: 'didnt' }],
    })
    expect(logMeasuresMock).toHaveBeenCalledWith({
      eventId: WALK_ID,
      entries: [{ measureId: DISTANCE_ID, value: 3, unit: 'km' }],
    })
    expect(status()).toHaveTextContent('Saved.')
  })

  it('refuses a negative value, marking its field', async () => {
    renderGoals()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.change(distance(), { target: { value: '-2' } })
    await pressSave()
    expect(alertText()).toBe('Enter zero or more for Run distance')
    expect(distance()).toHaveAttribute('aria-invalid', 'true')
    expect(saveMock).not.toHaveBeenCalled()
  })

  /** Collapses the list (the stored flag is set by the suite's beforeEach), rows still mounted. */
  function collapse(): void {
    const toggle = screen.getByRole('button', { name: /^Did/ })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  }

  function expectRevealed(): void {
    expect(screen.getByRole('button', { name: /^Did/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('radiogroup', { name: 'Did you do it? Walk' })).toBeVisible()
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBeNull()
  }

  it('expands a collapsed list for a goal value on an unanswered row, without remembering it', async () => {
    renderGoals()
    fireEvent.change(distance(), { target: { value: '8' } })
    collapse()
    await pressSave()
    expect(alertText()).toBe("Choose Did or Didn't for “Walk” to log its goal values.")
    expectRevealed()
  })

  it('expands a collapsed list for a refused goal value, without remembering it', async () => {
    renderGoals()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.change(distance(), { target: { value: '-2' } })
    collapse()
    await pressSave()
    expect(alertText()).toBe('Enter zero or more for Run distance')
    expectRevealed()
  })

  it('sends only the values when an answered row changed nothing else', async () => {
    renderGoals([{ ...WALK, answer: 'did', checkedIn: true }])
    expect(status()).toHaveTextContent('Saved.')
    fireEvent.change(distance(), { target: { value: '8' } })
    expect(status()).toHaveTextContent('Not saved yet.')
    await pressSave()
    expect(saveMock).not.toHaveBeenCalled()
    expect(logMeasuresMock).toHaveBeenCalledWith({
      eventId: WALK_ID,
      entries: [{ measureId: DISTANCE_ID, value: 8, unit: 'km' }],
    })
    expect(status()).toHaveTextContent('Saved.')
  })

  it('sends no values when the answers fail to save', async () => {
    saveMock.mockResolvedValueOnce({ error: 'Failed to save check-in' })
    renderGoals()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.change(distance(), { target: { value: '8' } })
    await pressSave()
    expect(alertText()).toContain(UNSURE_SAVE)
    expect(logMeasuresMock).not.toHaveBeenCalled()
  })

  it('marks each event saved on its own, so a retry resends only what failed', async () => {
    logMeasuresMock.mockImplementation(({ eventId }: { eventId: string }) =>
      Promise.resolve(
        eventId === READ_ID ? { error: 'Too many requests' } : { data: { saved: 1 } },
      ),
    )
    renderGoals()
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', 'Did'))
    fireEvent.change(distance(), { target: { value: '8' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Pages read (pages), Read' }), {
      target: { value: '30' },
    })
    await pressSave()
    expect(alertText()).toBe('Too many requests')
    expect(status()).toHaveTextContent('Not saved yet.')

    logMeasuresMock.mockReset().mockResolvedValue({ data: { saved: 1 } })
    await pressSave()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(logMeasuresMock).toHaveBeenCalledTimes(1)
    expect(logMeasuresMock).toHaveBeenCalledWith({
      eventId: READ_ID,
      entries: [{ measureId: PAGES_ID, value: 30 }],
    })
    expect(status()).toHaveTextContent('Saved.')
    expect(alertText()).toBe('')
  })

  it('marks only the refused row when the server refuses a measure shared by two rows', async () => {
    logMeasuresMock.mockImplementation(({ eventId }: { eventId: string }) =>
      Promise.resolve(
        eventId === READ_ID
          ? { error: 'Enter zero or more for Run distance', measureId: DISTANCE_ID }
          : { data: { saved: 1 } },
      ),
    )
    renderGoals([WALK, READ], { [WALK_ID]: DISTANCE, [READ_ID]: DISTANCE })
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', 'Did'))
    fireEvent.change(distance(), { target: { value: '8' } })
    const read = screen.getByRole('textbox', { name: 'Run distance (km), Read' })
    fireEvent.change(read, { target: { value: '9' } })
    await pressSave()
    expect(alertText()).toBe('Enter zero or more for Run distance')
    expect(read).toHaveAttribute('aria-invalid', 'true')
    expect(read).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    expect(distance()).not.toHaveAttribute('aria-invalid')
  })

  it('marks only the row whose value the client refuses, for a shared measure', async () => {
    renderGoals([WALK, READ], { [WALK_ID]: DISTANCE, [READ_ID]: DISTANCE })
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', 'Did'))
    const read = screen.getByRole('textbox', { name: 'Run distance (km), Read' })
    fireEvent.change(read, { target: { value: '-2' } })
    await pressSave()
    expect(read).toHaveAttribute('aria-invalid', 'true')
    expect(distance()).not.toHaveAttribute('aria-invalid')
  })

  it('sends nothing more after a thrown value write', async () => {
    logMeasuresMock.mockRejectedValueOnce(new Error('network'))
    renderGoals([WALK])
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.change(distance(), { target: { value: '8' } })
    await pressSave()
    expect(alertText()).toContain(UNSURE_SAVE)
    await pressSave()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(logMeasuresMock).toHaveBeenCalledTimes(1)
  })

  it('has no axe violations with goal fields, in either theme', async () => {
    renderGoals()
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
  describe('day note (private, beside the rating)', () => {
    const NOTE = 'Slept badly, long walk helped'
    const NOTE_LABEL = 'Note for today (optional)'

    function day(
      rating: DayRating | null,
      note: string | null,
      canTalkToCy = false,
    ): React.JSX.Element {
      return (
        <DayCheckIn reflection={reflection([WALK], rating)} note={note} canTalkToCy={canTalkToCy} />
      )
    }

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

    /** Lets every promise chained on a landed write run. */
    async function settle(): Promise<void> {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }

    /** More microtask turns than any write's promise chain is long. */
    const DRAIN_TURNS = 30

    /** Lets a landed write's promise chain run with no render in between. */
    async function drain(): Promise<void> {
      for (let turn = 0; turn < DRAIN_TURNS; turn += 1) await Promise.resolve()
    }

    /** A write that stays in flight until the returned function lands it. */
    function heldWrite(mock: typeof setRatingMock): (result: unknown) => void {
      let land: (result: unknown) => void = () => undefined
      mock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      return (result) => land(result)
    }

    it('shows today’s saved note in its field beside the rating', () => {
      render(day(4, NOTE))
      expect(noteBox()).toHaveValue(NOTE)
      expect(screen.queryByText('Save the check-in to add a note for today.')).toBeNull()
    })

    it('has no note field on an unrated day', () => {
      render(day(null, null))
      expect(screen.queryByRole('textbox', { name: NOTE_LABEL })).toBeNull()
      expect(screen.queryByText('Save the check-in to add a note for today.')).toBeNull()
    })

    it('offers the field as soon as a rating is picked, with no "save first" line', () => {
      render(day(null, null))
      rate(4)
      expect(noteBox()).toHaveValue('')
      expect(screen.queryByText('Save the check-in to add a note for today.')).toBeNull()
    })

    // One press of "Save check-in" is the whole first save: rating and note in
    // the row's ONE write, with no bare rating write beside it.
    it('saves a first note with its rating in one write', async () => {
      render(day(null, null))
      rate(4)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 4, note: NOTE })
      expect(alertText()).toBe('')
      expect(status()).toHaveTextContent('Saved.')
      expect(noteBox()).toHaveValue(NOTE)
      // Nothing is left for a second press.
      await pressSave()
      expect(alertText()).toBe('Nothing new to save.')
      expect(setRatingMock).toHaveBeenCalledTimes(1)
    })

    it('saves a first note with its rating in one write before handing off to Cy', async () => {
      render(day(null, null, true))
      rate(2)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
      })
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 2, note: NOTE })
      expect(startMock).toHaveBeenCalledWith()
    })

    it('keeps a refused first note and its pick, and the retry is one write again', async () => {
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(day(null, null))
      rate(4)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSave()
      expect(alertText()).toBe('Too many requests')
      expect(noteBox()).toHaveValue(NOTE)
      expect(chosenRating()).toBe('Rate today 4 of 5')
      expect(status()).toHaveTextContent('Not saved yet.')
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: '2026-12-07',
        rating: 4,
        note: NOTE,
      })
      expect(status()).toHaveTextContent('Saved.')
    })

    // A natively disabled button drops its focus to <body>; aria-disabled keeps it.
    it('keeps "Save check-in" focusable while a first note saves, and a second press writes nothing', async () => {
      let land: (result: unknown) => void = () => undefined
      setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      render(day(null, null))
      rate(4)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      const save = screen.getByRole('button', { name: 'Save check-in' })
      save.focus()
      await pressSave()
      expect(save).toHaveAttribute('aria-disabled', 'true')
      expect(save).not.toHaveAttribute('disabled')
      expect(save).toHaveFocus()
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => land({ data: { date: '2026-12-07', rating: 4 } }))
      expect(save).toHaveAttribute('aria-disabled', 'false')
      expect(save).toHaveFocus()
    })

    // "Save note" writes a note with the rating the server holds; with none
    // stored it would save a rating nobody pressed Save for, so it is not offered.
    it('offers "Save note" only once a rating is stored', async () => {
      render(day(null, null))
      rate(4)
      expect(noteBox()).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull()
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 4 })
      expect(saveNote()).toBeInTheDocument()
    })

    it('writes nothing when the card goes away with a first note typed and nothing saved', async () => {
      const { unmount } = render(day(null, null))
      rate(4)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      unmount()
      await settle()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    it('saves the note with the stored rating, not an unsaved pick, when the card goes away', () => {
      const { unmount } = render(day(3, null))
      rate(5)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      unmount()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: '2026-12-07',
        rating: 3,
        note: NOTE,
        expectedRating: 3,
        noteFrom: null,
      })
    })

    // Stored 3, pick 5, a note, "Save check-in", one more character while that
    // save is in flight, then away: the last write carries 5, never the old 3.
    it('never puts the old rating back when the card goes away mid-save with more typed', async () => {
      let land: (result: unknown) => void = () => undefined
      setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      const { unmount } = render(day(3, null))
      rate(5)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 5, note: NOTE })
      fireEvent.change(noteBox(), { target: { value: `${NOTE}!` } })
      unmount()
      land({ data: { date: '2026-12-07', rating: 5 } })
      await settle()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: '2026-12-07',
        rating: 5,
        note: `${NOTE}!`,
        expectedRating: 5,
        noteFrom: null,
        noteSent: NOTE,
      })
    })

    it('never puts the old rating back when a bare rating save is in flight and a note is typed', async () => {
      let land: (result: unknown) => void = () => undefined
      setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      const { unmount } = render(day(3, null))
      rate(5)
      await pressSave()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 5 })
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      unmount()
      land({ data: { date: '2026-12-07', rating: 5 } })
      await settle()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: '2026-12-07',
        rating: 5,
        note: NOTE,
        expectedRating: 5,
        noteFrom: null,
      })
    })

    // The save lands and the page changes before the card has rendered again:
    // what landed is known at once, so the old 3 is never put back over the 5.
    it('never puts the old rating back when the card goes away the moment a note save lands', async () => {
      const land = heldWrite(setRatingMock)
      const { unmount } = render(day(3, null))
      rate(5)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSave()
      fireEvent.change(noteBox(), { target: { value: `${NOTE}!` } })
      land({ data: { date: '2026-12-07', rating: 5 } })
      await drain()
      unmount()
      await settle()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: '2026-12-07',
        rating: 5,
        note: `${NOTE}!`,
        expectedRating: 5,
        noteFrom: null,
        noteSent: NOTE,
      })
    })

    it('never puts the old rating back when the card goes away the moment a bare rating save lands', async () => {
      const land = heldWrite(setRatingMock)
      const { unmount } = render(day(3, null))
      rate(5)
      await pressSave()
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      land({ data: { date: '2026-12-07', rating: 5 } })
      await drain()
      unmount()
      await settle()
      expect(setRatingMock).toHaveBeenCalledTimes(2)
      expect(setRatingMock).toHaveBeenLastCalledWith({
        date: '2026-12-07',
        rating: 5,
        note: NOTE,
        expectedRating: 5,
        noteFrom: null,
      })
    })

    it('saves the note with the saved rating, not an unsaved pick, and says so politely', async () => {
      render(day(4, null))
      rate(2)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(setRatingMock).toHaveBeenCalledWith({
        date: '2026-12-07',
        rating: 4,
        note: NOTE,
        expectedRating: 4,
      })
      const said = screen.getByText('Note saved.')
      expect(said.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite')
      expect(alertText()).toBe('')
    })

    it('drops "Note saved." once the text is edited again', async () => {
      render(day(4, null))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(screen.getByText('Note saved.')).toBeInTheDocument()
      fireEvent.change(noteBox(), { target: { value: `${NOTE}!` } })
      expect(screen.queryByText('Note saved.')).toBeNull()
    })

    it('shows a failed note save in the card’s alert and keeps the text', async () => {
      setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
      render(day(4, null))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      expect(alertText()).toBe('Too many requests')
      expect(screen.queryByText('Note saved.')).toBeNull()
      expect(noteBox()).toHaveValue(NOTE)
      await pressSaveNote()
      expect(alertText()).toBe('')
      expect(screen.getByText('Note saved.')).toBeInTheDocument()
    })

    it('blocks "Save check-in" and the chat while a note save is in flight', async () => {
      let land: (result: unknown) => void = () => undefined
      setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      render(day(4, null, true))
      rate(2)
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      await pressSaveNote()
      const save = screen.getByRole('button', { name: 'Save check-in' })
      const talk = screen.getByRole('button', { name: 'Talk it through with Cy' })
      expect(save).toHaveAttribute('aria-disabled', 'true')
      expect(talk).toHaveAttribute('aria-disabled', 'true')
      // The pending state shows, not only reads: both carry the aria-disabled style.
      for (const button of [save, talk]) {
        expect(button).toHaveClass('aria-disabled:cursor-not-allowed', 'aria-disabled:opacity-50')
      }
      await pressSave()
      await act(async () => {
        fireEvent.click(talk)
      })
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      expect(startMock).not.toHaveBeenCalled()
      await act(async () => land({ data: { date: '2026-12-07', rating: 4 } }))
      expect(save).toHaveAttribute('aria-disabled', 'false')
      await pressSave()
      expect(setRatingMock).toHaveBeenLastCalledWith({ date: '2026-12-07', rating: 2 })
    })

    it('holds "Save note" while the check-in is saving', async () => {
      let land: (result: unknown) => void = () => undefined
      setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
      render(day(4, null))
      rate(5)
      await pressSave()
      expect(saveNote()).toHaveAttribute('aria-disabled', 'true')
      expect(saveNote()).not.toHaveAttribute('disabled')
      saveNote().focus()
      await pressSaveNote()
      expect(saveNote()).toHaveFocus()
      expect(setRatingMock).toHaveBeenCalledTimes(1)
      await act(async () => land({ data: { date: '2026-12-07', rating: 5 } }))
      expect(saveNote()).toHaveAttribute('aria-disabled', 'false')
    })

    it('drops the note with a cleared rating, and starts empty when the day is rated again', async () => {
      render(day(4, NOTE))
      fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
      await pressSave()
      expect(clearRatingMock).toHaveBeenCalledWith({ date: '2026-12-07' })
      expect(screen.queryByRole('textbox', { name: NOTE_LABEL })).toBeNull()
      rate(3)
      await pressSave()
      expect(noteBox()).toHaveValue('')
    })

    it('never brings a cleared day back when the card goes away', async () => {
      const { unmount } = render(day(4, NOTE))
      fireEvent.change(noteBox(), { target: { value: 'Typed, then cleared' } })
      fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
      await pressSave()
      unmount()
      expect(setRatingMock).not.toHaveBeenCalled()
    })

    it('saves unsaved note text when the card goes away', () => {
      const { unmount } = render(day(4, null))
      fireEvent.change(noteBox(), { target: { value: NOTE } })
      unmount()
      expect(setRatingMock).toHaveBeenCalledWith({
        date: '2026-12-07',
        rating: 4,
        note: NOTE,
        expectedRating: 4,
        noteFrom: null,
      })
    })

    // "Save check-in" is the card's primary save: text typed beside a saved
    // rating is part of it, through the note field's own write, once.
    describe('typed and saved by "Save check-in"', () => {
      it('counts an unsaved note as a change and saves it with the saved rating, once', async () => {
        const { unmount } = render(day(3, null))
        expect(status()).toHaveTextContent('Saved.')
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        expect(status()).toHaveTextContent('Not saved yet.')
        await pressSave()
        expect(alertText()).toBe('')
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: '2026-12-07',
          rating: 3,
          note: NOTE,
          expectedRating: 3,
        })
        expect(status()).toHaveTextContent('Saved.')
        expect(noteBox()).toHaveValue(NOTE)
        // Nothing is left for a second press, or for the save made on going away.
        await pressSave()
        expect(alertText()).toBe('Nothing new to save.')
        unmount()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
      })

      it('sends a changed rating and the note in one write', async () => {
        render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        rate(5)
        await pressSave()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 5, note: NOTE })
        expect(status()).toHaveTextContent('Saved.')
        // The rating landed with it: a later note save carries the new rating.
        fireEvent.change(noteBox(), { target: { value: `${NOTE}!` } })
        await pressSaveNote()
        expect(setRatingMock).toHaveBeenLastCalledWith({
          date: '2026-12-07',
          rating: 5,
          note: `${NOTE}!`,
          expectedRating: 5,
        })
      })

      it('keeps the typed text and shows the reason when that save fails, then retries', async () => {
        setRatingMock.mockResolvedValueOnce({ error: 'Too many requests' })
        render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        await pressSave()
        expect(alertText()).toBe('Too many requests')
        expect(noteBox()).toHaveValue(NOTE)
        expect(status()).toHaveTextContent('Not saved yet.')
        await pressSave()
        expect(alertText()).toBe('')
        expect(setRatingMock).toHaveBeenCalledTimes(2)
        expect(status()).toHaveTextContent('Saved.')
      })

      it('saves the note before handing off to Cy', async () => {
        render(day(3, null, true))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
        })
        expect(setRatingMock).toHaveBeenCalledWith({
          date: '2026-12-07',
          rating: 3,
          note: NOTE,
          expectedRating: 3,
        })
        expect(startMock).toHaveBeenCalledWith()
      })
    })

    // The note's write carries a rating, so it would re-create a cleared row.
    describe('once the rating is cleared', () => {
      it('hides the field and writes no note on "Save check-in"', async () => {
        render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        expect(screen.queryByRole('textbox', { name: NOTE_LABEL })).toBeNull()
        await pressSave()
        expect(clearRatingMock).toHaveBeenCalledWith({ date: '2026-12-07' })
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('writes no note when the card goes away before the clear lands', async () => {
        let land: (result: unknown) => void = () => undefined
        clearRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        const { unmount } = render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        expect(clearRatingMock).toHaveBeenCalledTimes(1)
        unmount()
        await act(async () => land({ data: { date: '2026-12-07' } }))
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      // Stored 4 with a note, "Clear rating", "Save check-in" (the clear is in
      // flight), a new pick, more text, then away: the clear removes the note,
      // and the note's own save never writes a rating the server does not hold.
      it('writes nothing when the card goes away with a new pick and text while a saved clear is in flight', async () => {
        let land: (result: unknown) => void = () => undefined
        clearRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        const { unmount } = render(day(4, 'abc'))
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        expect(clearRatingMock).toHaveBeenCalledTimes(1)
        rate(3)
        fireEvent.change(noteBox(), { target: { value: 'abcd' } })
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land({ data: { date: '2026-12-07' } })
        await settle()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('saves that text with the stored rating when the clear in flight is refused', async () => {
        let land: (result: unknown) => void = () => undefined
        clearRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        const { unmount } = render(day(4, 'abc'))
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        rate(3)
        fireEvent.change(noteBox(), { target: { value: 'abcd' } })
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
        land({ error: 'Too many requests' })
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: '2026-12-07',
          rating: 4,
          note: 'abcd',
          expectedRating: 4,
          noteFrom: 'abc',
        })
      })

      it('writes nothing more when a first save is in flight, the rating is cleared and the card goes away', async () => {
        let land: (result: unknown) => void = () => undefined
        setRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        const { unmount } = render(day(null, null))
        rate(4)
        fireEvent.change(noteBox(), { target: { value: 'abc' } })
        await pressSave()
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        unmount()
        land({ data: { date: '2026-12-07', rating: 4 } })
        await settle()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 4, note: 'abc' })
        expect(clearRatingMock).not.toHaveBeenCalled()
      })

      // The clear took the saved note, not the text typed beside a later pick.
      it('keeps text typed beside a new pick when the clear lands, and the next save sends it', async () => {
        let land: (result: unknown) => void = () => undefined
        clearRatingMock.mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
        render(day(4, 'abc'))
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        rate(3)
        fireEvent.change(noteBox(), { target: { value: 'Typed after the clear' } })
        await act(async () => land({ data: { date: '2026-12-07' } }))
        await settle()
        expect(noteBox()).toHaveValue('Typed after the clear')
        expect(status()).toHaveTextContent('Not saved yet.')
        expect(setRatingMock).not.toHaveBeenCalled()
        await pressSave()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({
          date: '2026-12-07',
          rating: 3,
          note: 'Typed after the clear',
        })
        expect(status()).toHaveTextContent('Saved.')
      })

      // Stored 4 with a note, "Clear rating", "Save check-in", a new pick before
      // the clear's answer is back, nothing typed: the clear removed the note,
      // and the next save must not write it back.
      it('does not write the removed note back with a rating picked while the clear was in flight', async () => {
        const land = heldWrite(clearRatingMock)
        const { rerender } = render(day(4, NOTE))
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        expect(clearRatingMock).toHaveBeenCalledTimes(1)
        rate(3)
        await act(async () => land({ data: { date: '2026-12-07' } }))
        await settle()
        expect(noteBox()).toHaveValue('')
        // The page refreshes with what the server now holds.
        rerender(day(null, null))
        await settle()
        expect(noteBox()).toHaveValue('')
        await pressSave()
        expect(setRatingMock).toHaveBeenCalledTimes(1)
        expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 3 })
        expect(status()).toHaveTextContent('Saved.')
      })

      // Text edited and never saved goes with the clear too, and the outcome is
      // the same whichever side of the clear's answer the next pick falls on.
      it.each([
        ['just before', true],
        ['just after', false],
      ])(
        'takes text the field held when the clear was saved, the next pick coming %s the clear lands',
        async (_when, pickFirst) => {
          const land = heldWrite(clearRatingMock)
          render(day(4, NOTE))
          fireEvent.change(noteBox(), { target: { value: `${NOTE}, edited` } })
          fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
          await pressSave()
          if (pickFirst) rate(3)
          await act(async () => land({ data: { date: '2026-12-07' } }))
          await settle()
          if (!pickFirst) rate(3)
          expect(noteBox()).toHaveValue('')
          await pressSave()
          expect(setRatingMock).toHaveBeenCalledTimes(1)
          expect(setRatingMock).toHaveBeenCalledWith({ date: '2026-12-07', rating: 3 })
        },
      )

      it('leaves the text beside a new pick when the clear in flight is refused', async () => {
        const land = heldWrite(clearRatingMock)
        render(day(4, 'abc'))
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        await pressSave()
        rate(3)
        await act(async () => land({ error: 'Too many requests' }))
        await settle()
        expect(alertText()).toBe('Too many requests')
        expect(noteBox()).toHaveValue('abc')
      })

      // The clear lands and the page changes before the card has rendered
      // again: the day stays cleared, however the two fall in the same moment.
      it.each([
        [
          'in the same task',
          async (land: () => void, unmount: () => void): Promise<void> => {
            land()
            await drain()
            unmount()
          },
        ],
        [
          'in the same batch of updates',
          async (land: () => void, unmount: () => void): Promise<void> => {
            await act(async () => {
              land()
              await drain()
              unmount()
            })
          },
        ],
        [
          'a task later, with nothing rendered',
          async (land: () => void, unmount: () => void): Promise<void> => {
            land()
            await new Promise((resolve) => setTimeout(resolve, 0))
            unmount()
          },
        ],
      ])(
        'never brings a cleared day back when the card goes away %s as the clear lands',
        async (_when, landAndLeave) => {
          const land = heldWrite(clearRatingMock)
          const { unmount } = render(day(4, 'abc'))
          fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
          await pressSave()
          rate(3)
          fireEvent.change(noteBox(), { target: { value: 'abcd' } })
          await landAndLeave(() => land({ data: { date: '2026-12-07' } }), unmount)
          await settle()
          expect(setRatingMock).not.toHaveBeenCalled()
        },
      )

      it('writes no note when the card goes away with the clear still unsaved', () => {
        const { unmount } = render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        unmount()
        expect(setRatingMock).not.toHaveBeenCalled()
      })

      it('brings the typed text back when the rating is picked again before saving', () => {
        render(day(3, null))
        fireEvent.change(noteBox(), { target: { value: NOTE } })
        fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }))
        rate(3)
        expect(noteBox()).toHaveValue(NOTE)
      })
    })

    // The note is the owner's alone: the hand-off to Cy starts a chat with no
    // arguments and a fixed seed, so nothing typed or saved here can ride along.
    it('never puts the note in the hand-off to Cy', async () => {
      render(day(4, NOTE, true))
      fireEvent.change(noteBox(), { target: { value: `${NOTE}, and more` } })
      fireEvent.click(choice('Walk', 'Did'))
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Talk it through with Cy' }))
      })
      expect(startMock).toHaveBeenCalledWith()
      expect(pushMock).toHaveBeenCalledWith('/chat/conv-9?seed=day')
      const sent = JSON.stringify([saveMock.mock.calls, startMock.mock.calls, pushMock.mock.calls])
      expect(sent).not.toContain('Slept badly')
      expect(buildReflectionPrompt(reflection([WALK], 4))).not.toContain('Slept badly')
    })

    it('has no axe violations with a note, in either theme', async () => {
      render(day(4, NOTE, true))
      for (const theme of ['dark', 'light']) {
        document.documentElement.className = theme
        expect(await axe(document.body)).toHaveNoViolations()
      }
    })
  })
})

describe('DayCheckIn collapsible answers list (#800)', () => {
  beforeEach(() => {
    window.localStorage.clear()
    saveMock.mockReset().mockResolvedValue({ data: { savedAt: '2026-12-07T20:00:00.000Z' } })
    setRatingMock.mockReset().mockResolvedValue({ data: { date: '2026-12-07', rating: 4 } })
  })

  const DID = event({ id: WALK_ID, title: 'Walk', answer: 'did', checkedIn: true })
  const DIDNT = event({ id: READ_ID, title: 'Read', answer: 'didnt', checkedIn: true })

  function disclosure(name: string | RegExp): HTMLElement {
    return screen.getByRole('button', { name })
  }

  it('is collapsed by default, with the counts in its header', () => {
    renderDay([DID, DIDNT, GYM, event({ id: 'x', title: 'Extra', answer: 'did' })])
    const button = disclosure("Did 3 · Didn't 1")
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('radiogroup', { name: 'Did you do it? Walk' })).toBeNull()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('names itself for the zero cases', () => {
    renderDay([WALK, READ])
    expect(disclosure("Did / Didn't · none answered yet")).toHaveAttribute('aria-expanded', 'false')
  })

  it('links the button to the list it shows', () => {
    renderDay([WALK])
    const button = disclosure(/Did/)
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toContainElement(
      screen.getByRole('list'),
    )
  })

  it('expands and collapses, and remembers the choice for the next visit', () => {
    const first = renderDay([WALK])
    fireEvent.click(disclosure(/Did/))
    expect(screen.getByRole('radiogroup', { name: 'Did you do it? Walk' })).toBeVisible()
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBe('1')
    first.unmount()

    renderDay([WALK])
    expect(disclosure(/Did/)).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(disclosure(/Did/))
    expect(screen.queryByRole('radiogroup', { name: 'Did you do it? Walk' })).toBeNull()
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBeNull()
  })

  it('counts live as answers are chosen, and keeps them when the list is hidden again', () => {
    renderDay([WALK, READ])
    fireEvent.click(disclosure(/Did/))
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(choice('Read', "Didn't"))
    expect(disclosure(/Did 1/)).toHaveTextContent("Did 1 · Didn't 1")
    fireEvent.click(disclosure(/Did 1/))
    fireEvent.click(disclosure(/Did 1/))
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'true')
  })

  it('shows no disclosure on a day with no events', () => {
    renderDay([])
    expect(screen.queryByRole('button', { name: /Did/ })).toBeNull()
    expect(screen.getByText('Nothing on your calendar today.')).toBeInTheDocument()
  })

  it('still saves answers chosen before collapsing', async () => {
    renderDay([WALK])
    fireEvent.click(disclosure(/Did/))
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(disclosure(/Did 1/))
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({
      entries: [{ eventId: WALK_ID, answer: 'did' }],
    })
  })

  it('expands on a problem that names an event, without remembering that', async () => {
    renderDay([WALK, READ])
    fireEvent.click(disclosure(/Did/))
    fireEvent.click(choice('Walk', 'Did'))
    fireEvent.click(screen.getByRole('button', { name: 'Add a note, Read' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note, Read' }), {
      target: { value: 'Long' },
    })
    fireEvent.click(disclosure(/Did 1/))
    expect(screen.queryByRole('list')).toBeNull()
    window.localStorage.clear()

    await pressSave()
    expect(alertText()).toBe("Choose Did or Didn't for “Read” to keep its note.")
    expect(disclosure(/Did 1/)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('radiogroup', { name: 'Did you do it? Read' })).toBeVisible()
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBeNull()

    fireEvent.click(disclosure(/Did 1/))
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('expands on "nothing answered" when events are listed, without remembering it', async () => {
    renderDay([WALK])
    expect(screen.queryByRole('list')).toBeNull()
    await pressSave()
    expect(alertText()).toBe("Rate today, or choose Did or Didn't for an event.")
    expect(disclosure(/^Did/)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('radiogroup', { name: 'Did you do it? Walk' })).toBeVisible()
    expect(window.localStorage.getItem(DAY_EVENTS_OPEN_STORAGE_KEY)).toBeNull()
  })

  it('has no axe violations collapsed or expanded, in either theme', async () => {
    renderDay([DID, DIDNT, WALK])
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
    fireEvent.click(disclosure(/Did/))
    for (const theme of ['dark', 'light']) {
      document.documentElement.className = theme
      expect(await axe(document.body)).toHaveNoViolations()
    }
  })
})

describe('DayCheckIn saves name what changed', () => {
  const answered = (over: Partial<DayReflectionEvent> = {}): DayReflection =>
    reflection([
      event({ id: WALK_ID, title: 'Walk', answer: 'did', note: 'Slow', checkedIn: true, ...over }),
    ])

  function typeNote(text: string): void {
    fireEvent.change(screen.getByRole('textbox', { name: 'Note, Walk' }), {
      target: { value: text },
    })
  }

  async function pressSave(): Promise<void> {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
  }

  it('sends a changed note without the answer', async () => {
    render(<DayCheckIn reflection={answered()} canTalkToCy={false} />)
    typeNote('Faster')
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, note: 'Faster' }] })
  })

  it('sends a cleared note as an empty one, without the answer', async () => {
    render(<DayCheckIn reflection={answered()} canTalkToCy={false} />)
    typeNote(' ')
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, note: '' }] })
  })

  it('sends a changed answer without the note', async () => {
    render(<DayCheckIn reflection={answered()} canTalkToCy={false} />)
    fireEvent.click(choice('Walk', "Didn't"))
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, answer: 'didnt' }] })
  })

  it('leaves out an answer the server moved while the note was being typed', async () => {
    const { rerender } = render(<DayCheckIn reflection={answered()} canTalkToCy={false} />)
    typeNote('Faster')
    rerender(<DayCheckIn reflection={answered({ answer: 'didnt' })} canTalkToCy={false} />)
    expect(choice('Walk', "Didn't")).toBeChecked()
    await pressSave()
    expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK_ID, note: 'Faster' }] })
  })
})
