import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventActionsRow, seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
import { SERIES_CHANGED, SERIES_TIMES_CHANGED } from '@/lib/refusals'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from './use-row-actions'

// The Events page's edit dialogs, the real ones, left open while the row is
// changed elsewhere and the page refreshes under them. A save sends only what
// the person changed in the dialog (#1173).

const updateEventMock = vi.hoisted(() => vi.fn())
const updateSeriesMock = vi.hoisted(() => vi.fn())
const refreshMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return { ...actual, toast: { ...actual.toast, error: toastErrorMock } }
})
vi.mock('@/server/actions/events', () => ({
  updateEvent: updateEventMock,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: updateSeriesMock,
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC')
  updateEventMock.mockReset().mockResolvedValue({ data: {} })
  updateSeriesMock.mockReset().mockResolvedValue({ data: {} })
  refreshMock.mockReset()
  toastErrorMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

type User = ReturnType<typeof userEvent.setup>

const textBox = (name: string): HTMLInputElement => screen.getByRole('textbox', { name })
const clock = (name: string): HTMLInputElement => screen.getByRole('spinbutton', { name })

async function typeText(user: User, name: string, text: string): Promise<void> {
  await user.clear(textBox(name))
  await user.type(textBox(name), text)
}

async function typeHour(user: User, name: 'Start' | 'End', hour: number): Promise<void> {
  const field = clock(`${name} time hour`)
  await user.clear(field)
  await user.type(field, `${String(hour)}{Enter}`)
}

// A refusal's toast can show a moment before the button reads "Save" again.
const pressSave = async (user: User): Promise<void> =>
  user.click(await screen.findByRole('button', { name: /^save$/i }))

// Wednesday 9 December, in UTC.
const at = (hour: number, day = 9): string => new Date(Date.UTC(2026, 11, day, hour)).toISOString()
const time = (from: number, to: number, day = 9): EventTime => ({
  startAt: at(from, day),
  endAt: at(to, day),
  allDay: false,
})
const elsewhere = (current: EventTime): object => ({ error: TIME_CHANGED_ELSEWHERE, current })

const OPENED = time(9, 10)

describe('useEventActions: a row changed elsewhere under the open dialog', () => {
  const ROW: Partial<EventActionsRow> = {
    ...OPENED,
    title: 'Dentist',
    color: '#22c55e',
    location: 'Clinic',
    description: 'Bring ID',
    remindMinutesBefore: 10,
  }

  interface HarnessProps {
    readonly event: EventActionsRow
    readonly use24h?: boolean
  }

  function EventHarness({ event, use24h }: HarnessProps): React.JSX.Element {
    const { openEdit, dialogs } = useEventActions({ event, tracked: false, use24h })
    return (
      <>
        <button type="button" onClick={openEdit}>
          edit
        </button>
        {dialogs}
      </>
    )
  }

  const harness = (over: Partial<EventActionsRow> = {}): React.JSX.Element => (
    <EventHarness event={eventActionsRow({ ...ROW, ...over })} use24h />
  )

  interface Opened {
    readonly user: User
    readonly rerender: (ui: React.ReactNode) => void
  }

  async function open(over: Partial<EventActionsRow> = {}): Promise<Opened> {
    const user = userEvent.setup()
    const { rerender } = render(harness(over))
    await user.click(screen.getByRole('button', { name: 'edit' }))
    return { user, rerender }
  }

  const sent = (call: number): unknown => updateEventMock.mock.calls[call]![0]

  it('sends only the change', async () => {
    const { user, rerender } = await open()
    rerender(
      harness({
        ...time(14, 15),
        title: 'Renamed elsewhere',
        color: '#ef4444',
        location: 'Hospital',
        remindMinutesBefore: 30,
      }),
    )
    await typeText(user, 'Description', 'Mine')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sent(0)).toEqual({ id: 'evt-1', description: 'Mine' })
  })

  it('sends the person’s value of a field changed in both places', async () => {
    const { user, rerender } = await open()
    rerender(harness({ title: 'Renamed elsewhere', location: 'Hospital' }))
    await typeText(user, 'Title', 'Mine')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sent(0)).toEqual({ id: 'evt-1', title: 'Mine' })
  })

  it('never sends back a stored title past the cap, whatever it is now', async () => {
    const { user, rerender } = await open({ title: 'a'.repeat(MAX_TITLE_LENGTH + 1) })
    rerender(harness({ title: 'Shortened elsewhere' }))
    await typeText(user, 'Location', 'Mine')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sent(0)).toEqual({ id: 'evt-1', location: 'Mine' })
  })

  it('sends a time with the one it opened on', async () => {
    const { user, rerender } = await open()
    rerender(harness(time(8, 10)))
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(sent(0)).toEqual({ id: 'evt-1', ...time(9, 12), timeSeen: OPENED })
  })

  it.each([
    ['another start', time(8, 10), time(8, 12)],
    ['another end', time(9, 11), time(9, 12)],
    ['another day', time(9, 10, 10), time(9, 12, 10)],
  ])('puts the new end on %s stored now', async (_name, current, saved) => {
    updateEventMock.mockResolvedValueOnce(elsewhere(current))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({ id: 'evt-1', ...saved, timeSeen: current })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('stays open with the typed length after the stored start when the edit would end first', async () => {
    const current = time(13, 14)
    updateEventMock.mockResolvedValueOnce(elsewhere(current))
    const { user, rerender } = await open()
    await typeText(user, 'Title', 'Mine')
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The time is now Wed, Dec 9, 13:00 - 14:00. ' + 'Your change would end before it starts.',
      ),
    )
    expect(updateEventMock).toHaveBeenCalledTimes(1)
    expect(refreshMock).toHaveBeenCalledTimes(1)
    rerender(harness(current))
    expect(clock('Start time hour').value).toBe('13')
    expect(clock('End time hour').value).toBe('16')
    expect(textBox('Title').value).toBe('Mine')
    // Focus is in the dialog, not back on the button behind it.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(focused()))

    await typeHour(user, 'End', 17)
    await pressSave(user)
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({
      id: 'evt-1',
      title: 'Mine',
      ...time(13, 17),
      timeSeen: current,
    })
    // Closed at last, it hands focus back to the button that opened it.
    await waitFor(() => expect(screen.getByRole('button', { name: 'edit' })).toHaveFocus())
  })

  it.each([
    ['the start typed as it opened', 'Start', 9],
    ['the end typed as sent', 'End', 12],
  ] as const)(
    'shows the time stored now once a time field was only passed through: %s',
    async (_name, field, hour) => {
      let answer: (result: object) => void = () => undefined
      updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      const { user } = await open()
      await typeHour(user, 'End', 12)
      await pressSave(user)
      await typeHour(user, field, hour)
      await user.tab()
      await act(async () => answer(elsewhere(time(13, 14))))

      expect(clock('Start time hour').value).toBe('13')
      expect(clock('End time hour').value).toBe('16')
    },
  )

  it.each([
    ['the text fields', null, '13', '16'],
    ['the end retyped too', 16, '13', '16'],
    ['the end put back as it opened', 10, '13', '14'],
    ['an end that cannot follow the start stored now', 11, '13', '15'],
  ])('keeps what is typed while the refused save is in flight: %s', async (_n, end, from, to) => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await typeText(user, 'Title', 'Typed later')
    await typeText(user, 'Location', 'Room ')
    if (end !== null) {
      await typeHour(user, 'End', end)
      await user.tab()
    }
    const location = textBox('Location')
    await act(async () => answer(elsewhere(time(13, 14))))

    expect(textBox('Title').value).toBe('Typed later')
    expect(textBox('Location')).toBe(location)
    expect(location.value).toBe('Room ')
    expect(clock('Start time hour').value).toBe(from)
    expect(clock('End time hour').value).toBe(to)
  })

  it('takes the day and start stored now under an end typed before them', async () => {
    const current = time(13, 14, 12)
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await typeHour(user, 'End', 11)
    await user.tab()
    await act(async () => answer(elsewhere(current)))

    // An update alone makes no event run into the next day.
    expect(screen.queryByText('Ends the next day')).not.toBeInTheDocument()
    expect(clock('Start time hour').value).toBe('13')
    expect(clock('End time hour').value).toBe('15')
    await pressSave(user)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('keeps the typed length after a start typed past the end stored now', async () => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await typeHour(user, 'Start', 8)
    await pressSave(user)
    await typeHour(user, 'Start', 7)
    await user.tab()
    await act(async () => answer(elsewhere(time(5, 7, 12))))

    // The hour box keeps the digits as typed while its value stays.
    expect(Number(clock('Start time hour').value)).toBe(7)
    expect(clock('End time hour').value).toBe('10')
  })

  async function refusedWithFocus(current: EventTime): Promise<User> {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await user.click(clock('Start time hour'))
    await act(async () => answer(elsewhere(current)))
    return user
  }

  it('leaves a focused time field for the title and shows the stored time', async () => {
    const user = await refusedWithFocus(time(13, 14))

    expect(textBox('Title')).toHaveFocus()
    expect(clock('Start time hour').value).toBe('13')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({ id: 'evt-1', ...time(13, 16), timeSeen: time(13, 14) })
  })

  it('shows the stored time over digits a time field has not reported yet', async () => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await user.clear(clock('Start time hour'))
    await user.type(clock('Start time hour'), '08')
    await act(async () => answer(elsewhere(time(13, 14))))

    expect(textBox('Title')).toHaveFocus()
    expect(clock('Start time hour').value).toBe('13')
    expect(clock('End time hour').value).toBe('16')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({ id: 'evt-1', ...time(13, 16), timeSeen: time(13, 14) })
  })

  it('names the time stored now on a 12-hour clock unless told otherwise', async () => {
    updateEventMock.mockResolvedValueOnce(elsewhere(time(13, 14)))
    const user = userEvent.setup()
    render(<EventHarness event={eventActionsRow({ ...ROW })} />)
    await user.click(screen.getByRole('button', { name: 'edit' }))
    await typeHour(user, 'End', 11)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('is now Wed, Dec 9, 1:00 PM - 2:00 PM.'),
      ),
    )
  })

  it('saves the typed length after the stored start on the next try', async () => {
    updateEventMock.mockResolvedValueOnce(elsewhere(time(13, 14)))
    const { user } = await open()
    await typeText(user, 'Title', 'Mine')
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({
      id: 'evt-1',
      title: 'Mine',
      ...time(13, 16),
      timeSeen: time(13, 14),
    })
  })

  it('opens on the row as it is, not on a draft an earlier refusal left', async () => {
    updateEventMock.mockResolvedValueOnce(elsewhere(time(13, 14)))
    const { user, rerender } = await open()
    await typeText(user, 'Title', 'Mine')
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    rerender(harness(time(15, 16)))
    await user.click(screen.getByRole('button', { name: 'edit' }))

    expect(textBox('Title').value).toBe('Dentist')
    expect(clock('Start time hour').value).toBe('15')
  })

  it('reads a dialog opened during a pending save against the row it opened over', async () => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    const { user, rerender } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await user.keyboard('{Escape}')
    rerender(harness({ title: 'Renamed elsewhere' }))
    await user.click(screen.getByRole('button', { name: 'edit', hidden: true }))
    await act(async () => answer(elsewhere(time(13, 14))))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await typeText(user, 'Location', 'Home')
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({ id: 'evt-1', location: 'Home' })
  })

  it('returns focus from the next dialog after one closed before its save was refused', async () => {
    let answer: (result: object) => void = () => undefined
    updateEventMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    updateEventMock.mockResolvedValueOnce(elsewhere(time(13, 14)))
    const { user } = await open()
    const edit = screen.getByRole('button', { name: 'edit', hidden: true })
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await user.keyboard('{Escape}')
    await act(async () => answer(elsewhere(time(13, 14))))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await user.click(edit)
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(edit).toHaveFocus())
  })

  it('says the event has been deleted', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('This event has been deleted.'),
    )
  })

  it('tries again only once', async () => {
    updateEventMock
      .mockResolvedValueOnce(elsewhere(time(8, 10)))
      .mockResolvedValueOnce(elsewhere(time(7, 10)))
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('Could not save event'),
    )
    expect(updateEventMock).toHaveBeenCalledTimes(2)
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('useSeriesActions: a series changed elsewhere under the open dialog', () => {
  function SeriesHarness({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
    return <>{useSeriesActions({ series, initialEditOpen: true }).dialogs}</>
  }

  it('sends only the change, not the reminder or the gear switch', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <SeriesHarness series={seriesActionsRow({ remindMinutesBefore: 10, usesGear: false })} />,
    )
    rerender(
      <SeriesHarness
        series={seriesActionsRow({
          title: 'Renamed elsewhere',
          location: 'Track',
          color: '#ef4444',
          remindMinutesBefore: 30,
          usesGear: true,
        })}
      />,
    )
    await typeText(user, 'Description', 'Mine')
    await pressSave(user)

    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toEqual({ id: 'ser-1', description: 'Mine' })
  })

  it('sends a gear switch the person changed', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={seriesActionsRow({ usesGear: false })} />)
    await user.click(screen.getByRole('switch', { name: /gear/i }))
    await pressSave(user)

    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toEqual({ id: 'ser-1', usesGear: true })
  })
})

describe('useSeriesActions: a save refused as changed', () => {
  const onClosed = vi.fn()

  function SeriesHarness({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
    const { dialogs } = useSeriesActions({
      series,
      use24h: true,
      initialEditOpen: true,
      onEditClosed: onClosed,
    })
    return <>{dialogs}</>
  }

  const LATER = new Date(Date.UTC(2027, 0, 2)).toISOString()
  const latest = (over: Partial<SeriesActionsRow>): React.JSX.Element => (
    <SeriesHarness series={seriesActionsRow({ ...over, updatedAt: LATER })} />
  )
  const sentSeries = (call: number): unknown => updateSeriesMock.mock.calls[call]![0]

  async function refusedSave(
    user: User,
    edit: () => Promise<void>,
    refusal = SERIES_CHANGED,
  ): Promise<void> {
    updateSeriesMock.mockResolvedValueOnce({ error: refusal })
    await edit()
    await pressSave(user)
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(refusal))
  }

  beforeEach(() => onClosed.mockReset())

  it('stays open with everything typed, says why and loads the latest row', async () => {
    const user = userEvent.setup()
    render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, async () => {
      await typeText(user, 'Title', 'Mine')
      await typeHour(user, 'End', 12)
    })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(onClosed).not.toHaveBeenCalled()
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(textBox('Title').value).toBe('Mine')
    expect(clock('End time hour').value).toBe('12')
  })

  it('shows the latest row under what was typed, and a second save sends only that', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, async () => {
      await typeText(user, 'Title', 'Mine')
      await typeHour(user, 'End', 12)
    })
    rerender(latest({ startMinutes: 600, location: 'Track' }))

    expect(textBox('Title').value).toBe('Mine')
    expect(textBox('Location').value).toBe('Track')
    expect(clock('Start time hour').value).toBe('10')
    expect(clock('End time hour').value).toBe('12')
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(focused()))

    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({
      id: 'ser-1',
      title: 'Mine',
      startMinutes: 600,
      durationMin: 150,
      expectedTime: { startMinutes: 600, durationMin: 30 },
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('keeps a typed start with the end stored now', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, () => typeHour(user, 'Start', 6))
    rerender(latest({ durationMin: 45 }))

    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({
      id: 'ser-1',
      startMinutes: 360,
      durationMin: 105,
      expectedTime: { startMinutes: 420, durationMin: 45 },
    })
  })

  it('keeps an extra time typed beside one added elsewhere', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(
      user,
      () => user.click(screen.getByRole('button', { name: 'Add a time' })),
      SERIES_TIMES_CHANGED,
    )
    const mine = (updateSeriesMock.mock.calls[0]![0] as { slots: object[] }).slots[0]!
    const theirs = { slot: 1, startMinutes: 1080, durationMin: 45 }
    rerender(latest({ slots: [theirs] }))

    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({
      id: 'ser-1',
      slots: [theirs, { ...mine, slot: 2 }],
      expectedSlots: [theirs],
    })
  })

  it('keeps All day on when that was the typed change', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, () => user.click(screen.getByRole('switch', { name: 'All day' })))
    rerender(latest({ startMinutes: 600 }))

    expect(screen.getByRole('switch', { name: 'All day' })).toBeChecked()
  })

  it('keeps what is typed between the refusal and the latest row', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    await typeText(user, 'Title', 'Mine, at last')
    await typeText(user, 'Location', 'Pool')
    await typeHour(user, 'End', 12)
    rerender(latest({ startMinutes: 600, description: 'Laps' }))

    expect(textBox('Title').value).toBe('Mine, at last')
    expect(textBox('Location').value).toBe('Pool')
    expect(textBox('Description').value).toBe('Laps')
    expect(clock('End time hour').value).toBe('12')
  })

  it('keeps what is typed while the refused save is in flight', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    let answer: (result: object) => void = () => undefined
    updateSeriesMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await typeText(user, 'Title', 'Mine')
    await pressSave(user)
    await typeText(user, 'Location', 'Pool')
    await act(async () => answer({ error: SERIES_CHANGED }))
    rerender(latest({ startMinutes: 600 }))

    expect(textBox('Title').value).toBe('Mine')
    expect(textBox('Location').value).toBe('Pool')
    expect(clock('Start time hour').value).toBe('10')
  })

  it.each([
    ['the start', {}, {}, 'Start time hour', '10'],
    [
      'a day’s start that follows the series',
      { dayVariants: [{ weekday: 1, title: 'Long' }] },
      {},
      'Monday start hour',
      '10',
    ],
    [
      'a day’s own start',
      { dayVariants: [{ weekday: 1, startMinutes: 480 }] },
      { dayVariants: [{ weekday: 1, startMinutes: 540 }] },
      'Monday start hour',
      '09',
    ],
  ])(
    'sends only what was typed with focus left in %s as the latest row lands',
    async (_name, over, moved, field, shown) => {
      const user = userEvent.setup()
      const { rerender } = render(<SeriesHarness series={seriesActionsRow(over)} />)
      await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
      await user.click(clock(field))
      rerender(latest({ ...over, ...moved, startMinutes: 600 }))

      expect(textBox('Title')).toHaveFocus()
      expect(clock(field).value).toBe(shown)
      await pressSave(user)
      await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
      expect(sentSeries(1)).toEqual({ id: 'ser-1', title: 'Mine' })
    },
  )

  it('sends only what was typed with focus left in an extra time of the day', async () => {
    const slot = { slot: 1, startMinutes: 1080, durationMin: 45 }
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow({ slots: [slot] })} />)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    const field = screen
      .getAllByRole('spinbutton', { name: /start hour$/ })
      .find((input) => (input as HTMLInputElement).value === '18') as HTMLInputElement
    const name = field.getAttribute('aria-label')!
    await user.click(field)
    rerender(latest({ slots: [{ ...slot, startMinutes: 1140 }] }))

    expect(textBox('Title')).toHaveFocus()
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name }).value).toBe('19')
    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({ id: 'ser-1', title: 'Mine' })
  })

  it('shows the target the rule gave and sends none when the row gains one', async () => {
    const before = { weekdays: [1, 3], weeklyTarget: null }
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow(before)} />)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    rerender(latest({ weekdays: [1, 3, 5], weeklyTarget: 2 }))

    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: /weekly target/i }).value).toBe(
      '2',
    )
    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({ id: 'ser-1', title: 'Mine' })
  })

  it('leaves focus, caret and the text as typed when the latest row lands', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    await user.click(textBox('Location'))
    await user.keyboard('Room ')
    const location = textBox('Location')
    rerender(latest({ startMinutes: 600, description: 'Laps' }))

    expect(textBox('Location')).toBe(location)
    expect(location).toHaveFocus()
    expect(location.value).toBe('Room ')
    expect(location.selectionStart).toBe(5)
    expect(textBox('Description').value).toBe('Laps')
    expect(clock('Start time hour').value).toBe('10')
    await user.keyboard('12')
    expect(location.value).toBe('Room 12')
    expect(textBox('Title').value).toBe('Mine')

    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(2))
    expect(sentSeries(1)).toEqual({ id: 'ser-1', title: 'Mine', location: 'Room 12' })
  })

  it('keeps what is typed while the save is in flight and the row lands first', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    let answer: (result: object) => void = () => undefined
    updateSeriesMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await typeText(user, 'Title', 'Mine')
    await pressSave(user)
    await typeText(user, 'Location', 'Pool ')
    rerender(latest({ startMinutes: 600 }))
    await act(async () => answer({ error: SERIES_CHANGED }))

    expect(textBox('Title').value).toBe('Mine')
    expect(textBox('Location').value).toBe('Pool ')
    expect(clock('Start time hour').value).toBe('10')
  })

  it('keeps only what was typed when the row lands during a second refused save', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<SeriesHarness series={seriesActionsRow()} />)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    let answer: (result: object) => void = () => undefined
    updateSeriesMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await pressSave(user)
    rerender(latest({ startMinutes: 600 }))
    await act(async () => answer({ error: SERIES_CHANGED }))
    const newest = new Date(Date.UTC(2027, 0, 3)).toISOString()
    rerender(<SeriesHarness series={seriesActionsRow({ startMinutes: 660, updatedAt: newest })} />)

    expect(clock('Start time hour').value).toBe('11')
    await pressSave(user)
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(3))
    expect(sentSeries(2)).toEqual({ id: 'ser-1', title: 'Mine' })
  })

  it('returns focus from the next dialog after one closed before the latest row', async () => {
    const user = userEvent.setup()
    function Reopenable({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
      const { openEdit, dialogs } = useSeriesActions({ series, use24h: true })
      return (
        <>
          <button type="button" onClick={openEdit}>
            edit
          </button>
          {dialogs}
        </>
      )
    }
    const { rerender } = render(<Reopenable series={seriesActionsRow()} />)
    const edit = screen.getByRole('button', { name: 'edit' })
    await user.click(edit)
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    await user.click(screen.getByRole('button', { name: /^cancel$/i }))
    await waitFor(() => expect(edit).toHaveFocus())
    rerender(<Reopenable series={seriesActionsRow({ startMinutes: 600, updatedAt: LATER })} />)
    await user.click(edit)
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(edit).toHaveFocus())
  })

  it('returns focus from the next dialog after one closed while its save was in flight', async () => {
    const user = userEvent.setup()
    function Reopenable(): React.JSX.Element {
      const { openEdit, dialogs } = useSeriesActions({ series: seriesActionsRow(), use24h: true })
      return (
        <>
          <button type="button" onClick={openEdit}>
            edit
          </button>
          {dialogs}
        </>
      )
    }
    render(<Reopenable />)
    const edit = screen.getByRole('button', { name: 'edit' })
    await user.click(edit)
    let answer: (result: object) => void = () => undefined
    updateSeriesMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await typeText(user, 'Title', 'Mine')
    await pressSave(user)
    await user.keyboard('{Escape}')
    await act(async () => answer({ error: SERIES_CHANGED }))
    await user.click(edit)
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(edit).toHaveFocus())
  })

  it('opens on the row as it is once closed, not on the typed draft', async () => {
    const user = userEvent.setup()
    function Reopenable({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
      const { openEdit, dialogs } = useSeriesActions({ series, use24h: true })
      return (
        <>
          <button type="button" onClick={openEdit}>
            edit
          </button>
          {dialogs}
        </>
      )
    }
    const { rerender } = render(<Reopenable series={seriesActionsRow()} />)
    await user.click(screen.getByRole('button', { name: 'edit' }))
    await refusedSave(user, () => typeText(user, 'Title', 'Mine'))
    rerender(<Reopenable series={seriesActionsRow({ startMinutes: 600, updatedAt: LATER })} />)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'edit' })).toHaveFocus())
    await user.click(screen.getByRole('button', { name: 'edit' }))

    expect(textBox('Title').value).toBe('Morning run')
    expect(clock('Start time hour').value).toBe('10')
  })
})

function focused(): HTMLElement {
  return document.activeElement as HTMLElement
}
