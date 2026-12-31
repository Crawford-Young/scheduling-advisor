import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayReflection, DayReflectionEvent } from '@/lib/day-check-in'
import { DAY_EVENTS_OPEN_STORAGE_KEY } from '@/hooks/use-day-events-open'
import { DayCheckIn } from './day-check-in'

const refreshMock = vi.hoisted(() => vi.fn())
const saveMock = vi.hoisted(() => vi.fn())
const rateMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}))
vi.mock('@/server/actions/day-reflection', () => ({
  saveDayCheckInChanges: (input: unknown) => saveMock(input),
  startReflectionChat: vi.fn(),
}))
vi.mock('@/server/actions/day-ratings', () => ({
  setDayRating: (input: unknown) => rateMock(input),
  clearDayRating: vi.fn(),
}))
vi.mock('@/server/actions/check-in-measures', () => ({ logCheckInMeasures: vi.fn() }))

const WALK: DayReflectionEvent = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Walk',
  timeLabel: '8:00 AM',
  answer: null,
  note: '',
  checkedIn: false,
  sessionCheckIn: false,
}

const WEDNESDAY: DayReflection = {
  dayLabel: 'Wednesday, December 30',
  date: '2026-12-30',
  rating: null,
  events: [WALK],
}
const THURSDAY: DayReflection = {
  dayLabel: 'Thursday, December 31',
  date: '2026-12-31',
  rating: null,
  events: [],
}

function card(reflection: DayReflection = WEDNESDAY): React.JSX.Element {
  return <DayCheckIn reflection={reflection} canTalkToCy={false} />
}

/** Lets this many local midnights pass under the open page. */
function midnights(count: number): void {
  act(() => {
    vi.advanceTimersByTime(count * 24 * 60 * 60 * 1000)
  })
}

function heading(): HTMLElement {
  return screen.getByRole('heading', { level: 2 })
}

function answer(): void {
  const group = screen.getByRole('radiogroup', { name: 'Did you do it? Walk' })
  fireEvent.click(within(group).getByRole('radio', { name: 'Did' }))
}

async function press(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
  })
}

describe('DayCheckIn left open past midnight', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 30, 23, 0))
    refreshMock.mockReset()
    saveMock.mockReset().mockResolvedValue({ data: { savedAt: '2026-12-31T00:00:00.000Z' } })
    rateMock.mockReset().mockResolvedValue({ data: { rating: 4 } })
    window.localStorage.setItem(DAY_EVENTS_OPEN_STORAGE_KEY, '1')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('names the day as yesterday and offers today, without reading the page by itself', async () => {
    render(card())
    expect(heading()).toHaveTextContent('Today · Wednesday, December 30')
    expect(screen.queryByText(/It's a new day/)).toBeNull()

    midnights(1)

    expect(heading()).toHaveTextContent('Yesterday · Wednesday, December 30')
    expect(screen.getByRole('radiogroup', { name: 'How was yesterday?' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Rate yesterday 4 of 5' })).toBeInTheDocument()
    expect(screen.getByText("It's a new day.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show today' })).toHaveClass('min-h-11')
    expect(refreshMock).not.toHaveBeenCalled()

    await press('Save check-in')
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Rate yesterday, or choose Did or Didn't for an event.",
    )
  })

  it('names the note field for the day once a rating is picked', () => {
    render(card())
    midnights(1)
    fireEvent.click(screen.getByRole('radio', { name: 'Rate yesterday 4 of 5' }))
    expect(screen.getByLabelText('Note for yesterday (optional)')).toBeInTheDocument()
  })

  it('gives only the date once two days have passed', async () => {
    render(card({ ...WEDNESDAY, events: [] }))
    midnights(2)
    expect(heading().textContent).toBe('Wednesday, December 30')
    expect(screen.getByRole('radiogroup', { name: 'How was this day?' })).toBeInTheDocument()
    expect(screen.getByText('Nothing on your calendar that day.')).toBeInTheDocument()
    await press('Save check-in')
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a rating for that day.')
  })

  it('reads the page on Show today, and moves focus to the new heading', async () => {
    const { rerender } = render(card())
    midnights(1)
    screen.getByRole('button', { name: 'Show today' }).focus()
    await press('Show today')
    expect(refreshMock).toHaveBeenCalledTimes(1)

    rerender(card(THURSDAY))

    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(screen.queryByText(/It's a new day/)).toBeNull()
    expect(heading()).toHaveFocus()
    expect(screen.queryByText('Saved.')).toBeNull()
  })

  it('leaves focus where it went while today was being read', async () => {
    const { rerender } = render(card())
    midnights(1)
    await press('Show today')
    const choice = screen.getByRole('radio', { name: 'Rate yesterday 4 of 5' })
    choice.focus()
    rerender(card(THURSDAY))
    expect(choice).toHaveFocus()
  })

  it('keeps the day and what was chosen while unsaved, then opens today once saved', async () => {
    const { rerender } = render(card())
    answer()
    midnights(1)
    expect(
      screen.getByText("It's a new day. Save this one first, then today opens."),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show today' })).toBeNull()

    // Another save on the page reads it again: the card stays on its day.
    rerender(card(THURSDAY))
    expect(heading()).toHaveTextContent('Yesterday · Wednesday, December 30')
    expect(screen.getByRole('radio', { name: 'Did' })).toBeChecked()

    await press('Save check-in')

    expect(saveMock).toHaveBeenCalledWith({ entries: [{ eventId: WALK.id, answer: 'did' }] })
    expect(refreshMock).toHaveBeenCalled()
    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(screen.queryByText('Saved.')).toBeNull()
  })

  it('stays on its day when the save after midnight fails', async () => {
    saveMock.mockResolvedValue({ error: 'Too many requests' })
    const { rerender } = render(card())
    answer()
    midnights(1)
    rerender(card(THURSDAY))
    await press('Save check-in')
    expect(heading()).toHaveTextContent('Yesterday · Wednesday, December 30')
    expect(screen.getByRole('alert')).toHaveTextContent('Too many requests')
  })

  it('says the earlier day is saved once today opens after a save, until something new is chosen', async () => {
    const { rerender } = render(card())
    answer()
    midnights(1)
    rerender(card(THURSDAY))
    await press('Save check-in')

    const line = screen.getByText('Saved. This is the new day.')
    expect(line).toHaveAttribute('aria-live', 'polite')
    fireEvent.click(screen.getByRole('radio', { name: 'Rate today 4 of 5' }))
    expect(screen.queryByText('Saved. This is the new day.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Clear/ }))
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    expect(screen.queryByText('Saved. This is the new day.')).toBeNull()
  })

  it('moves focus to the heading when the button that saved the note goes with its day', async () => {
    const rated = { ...WEDNESDAY, rating: 4 as const }
    const { rerender } = render(card(rated))
    midnights(1)
    fireEvent.change(screen.getByLabelText('Note for yesterday (optional)'), {
      target: { value: 'Long walk' },
    })
    rerender(card(THURSDAY))
    const button = screen.getByRole('button', { name: 'Save note' })
    button.focus()
    await press('Save note')

    expect(rateMock).toHaveBeenCalledWith(
      expect.objectContaining({ date: '2026-12-30', note: 'Long walk' }),
    )
    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(heading()).toHaveFocus()
    expect(screen.getByText('Saved. This is the new day.')).toBeInTheDocument()
  })

  it('offers today anyway when the held day cannot be saved, and drops what was chosen', async () => {
    saveMock.mockResolvedValue({ error: 'Event not found' })
    const both = { ...THURSDAY, events: [WALK] }
    const { rerender } = render(card())
    answer()
    midnights(1)
    expect(screen.queryByRole('button', { name: 'Show today anyway' })).toBeNull()
    rerender(card(both))
    expect(screen.queryByRole('button', { name: 'Show today anyway' })).toBeNull()
    await press('Save check-in')
    expect(screen.getByRole('alert')).toHaveTextContent('Event not found')

    screen.getByRole('button', { name: 'Show today anyway' }).focus()
    await press('Show today anyway')

    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(heading()).toHaveFocus()
    expect(screen.getByRole('radio', { name: 'Did' })).not.toBeChecked()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(screen.queryByText('Saved. This is the new day.')).toBeNull()
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
  })

  it('reads the page for today anyway only on a press, and keeps the choice until it comes', async () => {
    saveMock.mockResolvedValue({ error: 'Too many requests' })
    const { rerender } = render(card())
    answer()
    midnights(1)
    await press('Save check-in')
    // A read by itself could leave the page, and what was chosen with it.
    expect(refreshMock).not.toHaveBeenCalled()
    await press('Show today anyway')
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('radio', { name: 'Did' })).toBeChecked()

    rerender(card({ ...THURSDAY, events: [WALK] }))
    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(screen.getByRole('radio', { name: 'Did' })).not.toBeChecked()
  })

  it('keeps the choice when today anyway finds it is still the same day', async () => {
    saveMock.mockResolvedValue({ error: 'Too many requests' })
    const { rerender } = render(card())
    answer()
    midnights(1)
    await press('Save check-in')
    await press('Show today anyway')
    rerender(card({ ...WEDNESDAY }))
    expect(heading()).toHaveTextContent('Today · Wednesday, December 30')
    expect(screen.getByRole('radio', { name: 'Did' })).toBeChecked()

    // The press is spent: the next day waits again.
    midnights(1)
    rerender(card(THURSDAY))
    expect(heading()).toHaveTextContent('Yesterday · Wednesday, December 30')
  })

  it('opens today by itself when a later try lands', async () => {
    saveMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const { rerender } = render(card())
    answer()
    midnights(1)
    await press('Save check-in')
    rerender(card(THURSDAY))
    await press('Save check-in')
    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
    expect(screen.queryByRole('button', { name: /Show today/ })).toBeNull()
  })

  it('does not offer today anyway for a line raised before midnight, or one with nothing sent', async () => {
    const { rerender } = render(card())
    await press('Save check-in')
    answer()
    midnights(1)
    rerender(card(THURSDAY))
    expect(screen.queryByRole('button', { name: /Show today/ })).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: 'Did' }))
    expect(screen.queryByRole('button', { name: 'Show today anyway' })).toBeNull()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('offers today anyway after a refused note, but not while the note is being saved', async () => {
    rateMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const { rerender } = render(card({ ...WEDNESDAY, rating: 4 }))
    midnights(1)
    fireEvent.change(screen.getByLabelText('Note for yesterday (optional)'), {
      target: { value: 'Long walk' },
    })
    await press('Save note')
    rerender(card(THURSDAY))
    expect(screen.getByRole('button', { name: 'Show today anyway' })).toBeInTheDocument()

    let land: (result: unknown) => void = () => undefined
    rateMock.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)))
    await press('Save note')
    expect(screen.queryByRole('button', { name: 'Show today anyway' })).toBeNull()
    await act(async () => land({ data: { rating: 4 } }))
    expect(heading()).toHaveTextContent('Today · Thursday, December 31')
  })

  it('forgets a refusal once the page says it is still the same day', async () => {
    saveMock.mockResolvedValue({ error: 'Too many requests' })
    const { rerender } = render(card())
    answer()
    midnights(1)
    await press('Save check-in')
    rerender(card({ ...WEDNESDAY }))
    expect(heading()).toHaveTextContent('Today · Wednesday, December 30')
    midnights(1)
    rerender(card(THURSDAY))
    expect(screen.queryByRole('button', { name: /Show today/ })).toBeNull()
  })

  it('goes back to today when the page is read again and it is still the same day', async () => {
    const { rerender } = render(card())
    midnights(1)
    await press('Show today')
    rerender(card({ ...WEDNESDAY }))

    expect(heading()).toHaveTextContent('Today · Wednesday, December 30')
    expect(screen.queryByText("It's a new day.")).toBeNull()
    midnights(1)
    expect(heading()).toHaveTextContent('Yesterday · Wednesday, December 30')
  })

  it('says nothing of a new day when a note is saved and it is still the same day', async () => {
    const rated = { ...WEDNESDAY, rating: 4 as const }
    const { rerender } = render(card(rated))
    midnights(1)
    fireEvent.change(screen.getByLabelText('Note for yesterday (optional)'), {
      target: { value: 'Long walk' },
    })
    await press('Save note')
    rerender(card({ ...rated }))
    expect(heading()).toHaveTextContent('Today · Wednesday, December 30')
    expect(screen.queryByText('Saved. This is the new day.')).toBeNull()
  })

  it('announces the new day from a line that was there before midnight', () => {
    render(card())
    const line = document.querySelector('[data-new-day]')!
    expect(line).toBeEmptyDOMElement()
    midnights(1)
    expect(line).toHaveTextContent("It's a new day.")
    expect(line).toHaveAttribute('aria-live', 'polite')
  })
})
