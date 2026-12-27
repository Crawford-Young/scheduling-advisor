import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventActionsRow, seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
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

  it('stays open on the time stored now when the edit would end first', async () => {
    const current = time(13, 14)
    updateEventMock.mockResolvedValueOnce(elsewhere(current))
    const { user, rerender } = await open()
    await typeText(user, 'Title', 'Mine')
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith(
        'The time was changed elsewhere to Wed, Dec 9, 13:00 - 14:00. ' +
          'Your change would end before it starts.',
      ),
    )
    expect(updateEventMock).toHaveBeenCalledTimes(1)
    expect(refreshMock).toHaveBeenCalledTimes(1)
    rerender(harness(current))
    expect(clock('Start time hour').value).toBe('13')
    expect(clock('End time hour').value).toBe('14')
    expect(textBox('Title').value).toBe('Mine')
    // Focus is in the dialog, not back on the button behind it.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(focused()))

    await typeHour(user, 'End', 16)
    await pressSave(user)
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({
      id: 'evt-1',
      title: 'Mine',
      ...time(13, 16),
      timeSeen: current,
    })
    // Closed at last, it hands focus back to the button that opened it.
    await waitFor(() => expect(screen.getByRole('button', { name: 'edit' })).toHaveFocus())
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
        expect.stringContaining('to Wed, Dec 9, 1:00 PM - 2:00 PM.'),
      ),
    )
  })

  it('sends no time after a refusal when the person leaves the one shown', async () => {
    updateEventMock.mockResolvedValueOnce(elsewhere(time(13, 14)))
    const { user } = await open()
    await typeText(user, 'Title', 'Mine')
    await typeHour(user, 'End', 12)
    await pressSave(user)
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await pressSave(user)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(sent(1)).toEqual({ id: 'evt-1', title: 'Mine' })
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

  it('says the event was deleted elsewhere', async () => {
    updateEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const { user } = await open()
    await typeHour(user, 'End', 12)
    await pressSave(user)

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledExactlyOnceWith('This event was deleted elsewhere.'),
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

function focused(): HTMLElement {
  return document.activeElement as HTMLElement
}
