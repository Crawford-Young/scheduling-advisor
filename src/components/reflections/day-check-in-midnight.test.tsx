import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayReflection, DayReflectionEvent } from '@/lib/day-check-in'
import { DAY_EVENTS_OPEN_STORAGE_KEY } from '@/hooks/use-day-events-open'
import { DayCheckIn } from './day-check-in'

const refreshMock = vi.hoisted(() => vi.fn())
const saveMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: refreshMock }),
}))
vi.mock('@/server/actions/day-reflection', () => ({
  saveDayCheckInChanges: (input: unknown) => saveMock(input),
  startReflectionChat: vi.fn(),
}))
vi.mock('@/server/actions/day-ratings', () => ({ setDayRating: vi.fn(), clearDayRating: vi.fn() }))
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
})
