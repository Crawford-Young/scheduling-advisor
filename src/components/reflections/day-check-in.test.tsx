import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NO_TOKENS_ERROR, type DayReflection, type DayReflectionEvent } from '@/lib/day-check-in'
import { DayCheckIn } from './day-check-in'

const pushMock = vi.hoisted(() => vi.fn())
const saveMock = vi.hoisted(() => vi.fn())
const startMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }))
vi.mock('@/server/actions/day-reflection', () => ({
  saveDayCheckIn: (input: unknown) => saveMock(input),
  startReflectionChat: () => startMock(),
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

function reflection(events: readonly DayReflectionEvent[]): DayReflection {
  return { dayLabel: 'Monday, December 7', date: '2026-12-07', rating: null, events }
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

function status(): HTMLElement {
  return screen.getByText(/^(Saved\.|Not saved yet\.|Saving…)$/).closest('[aria-live]')!
}

function alertText(): string {
  return screen.getByRole('alert').textContent ?? ''
}

describe('DayCheckIn', () => {
  beforeEach(() => {
    pushMock.mockReset()
    saveMock.mockReset().mockResolvedValue({ data: { savedAt: '2026-12-07T20:00:00.000Z' } })
    startMock.mockReset().mockResolvedValue({ data: { id: 'conv-9' } })
  })

  it('heads the section "Today · <day>" as an h2 that names it', () => {
    renderDay()
    const heading = screen.getByRole('heading', { level: 2, name: 'Today · Monday, December 7' })
    expect(screen.getByRole('region', { name: 'Today · Monday, December 7' })).toContainElement(
      heading,
    )
  })

  it('is the #day-check-in anchor the calendar prompt and Me link to', () => {
    renderDay()
    const section = screen.getByRole('region', { name: 'Today · Monday, December 7' })
    expect(section).toHaveAttribute('id', 'day-check-in')
    expect(section).toHaveClass('scroll-mt-4')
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
        { eventId: READ_ID, answer: 'didnt', note: '' },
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
      entries: [{ eventId: READ_ID, answer: 'did', note: '' }],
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

  it('refuses to save with nothing answered, without calling the server', async () => {
    renderDay()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save check-in' }))
    })
    expect(saveMock).not.toHaveBeenCalled()
    expect(alertText()).toBe("Choose Did or Didn't for at least one event.")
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

  it('shows one muted line and no save when nothing is on the calendar today', () => {
    renderDay([])
    expect(screen.getByText('Nothing on your calendar today.')).toHaveClass('text-muted-foreground')
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save check-in' })).toBeNull()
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
      entries: [{ eventId: READ_ID, answer: 'did', note: '' }],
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
      entries: [{ eventId: READ_ID, answer: 'did', note: '' }],
    })
    expect(status()).toHaveTextContent('Saved.')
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
      entries: [{ eventId: WALK_ID, answer: 'did', note: '' }],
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
      entries: [{ eventId: READ_ID, answer: 'did', note: '' }],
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

  it('shows a thrown save as a failure, keeps drafts and allows a retry', async () => {
    saveMock.mockRejectedValueOnce(new Error('fetch failed'))
    renderDay()
    fireEvent.click(choice('Walk', 'Did'))
    const save = screen.getByRole('button', { name: 'Save check-in' })
    await act(async () => {
      fireEvent.click(save)
    })
    expect(alertText()).toBe('Failed to save check-in')
    expect(choice('Walk', 'Did')).toHaveAttribute('aria-checked', 'true')
    expect(status()).toHaveTextContent('Not saved yet.')
    await act(async () => {
      fireEvent.click(save)
    })
    expect(saveMock).toHaveBeenCalledTimes(2)
    expect(alertText()).toBe('')
    expect(status()).toHaveTextContent('Saved.')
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

  it('shows no Save button or status for a day of only session rows', () => {
    renderDay([GYM])
    expect(screen.queryByRole('button', { name: 'Save check-in' })).toBeNull()
    expect(screen.queryByText('Not saved yet.')).toBeNull()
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
    expect(alertText()).toBe('Failed to save check-in')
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

  it('has no axe violations on an empty day', async () => {
    renderDay([], true)
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
