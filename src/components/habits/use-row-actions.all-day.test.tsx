import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { TIME_CHANGED_ELSEWHERE, type EventTime } from '@/lib/time-changed'
import { useEventActions, type EventActionsRow } from './use-row-actions'

// An all-day event made in another zone: the Events row prints its own day, and
// the editor and its messages must name that day too.

const updateEventMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return { ...actual, toast: { ...actual.toast, error: toastErrorMock } }
})
vi.mock('@/server/actions/events', () => ({ updateEvent: updateEventMock, deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
  countKeptFixedOccurrences: vi.fn(),
}))
vi.mock('@/server/actions/series-added', () => ({ countAddedEvents: vi.fn() }))

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 0, 2, 12))
  updateEventMock.mockReset().mockResolvedValue({ data: {} })
  toastErrorMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

/** All day on `day` of January 2026 in Auckland: from 11:00 UTC the day before. */
const aucklandDay = (day: number): EventTime => ({
  startAt: new Date(Date.UTC(2026, 0, day - 1, 11)).toISOString(),
  endAt: new Date(Date.UTC(2026, 0, day, 10, 59)).toISOString(),
  allDay: true,
})
const local = (day: number, hours = 0, minutes = 0): string =>
  new Date(2026, 0, day, hours, minutes).toISOString()

function Harness({ event }: { readonly event: EventActionsRow }): React.JSX.Element {
  const { openEdit, dialogs } = useEventActions({ event, tracked: false })
  return (
    <>
      <button type="button" onClick={openEdit}>
        edit
      </button>
      {dialogs}
    </>
  )
}

async function open(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup()
  render(<Harness event={eventActionsRow({ title: 'Fair', ...aucklandDay(8) })} />)
  await user.click(screen.getByRole('button', { name: 'edit' }))
  return user
}

type User = ReturnType<typeof userEvent.setup>

async function moveTo(user: User, dayName: RegExp): Promise<void> {
  await user.click(screen.getByRole('button', { name: /^Date / }))
  await user.click(screen.getByRole('button', { name: dayName }))
  await user.click(screen.getByRole('button', { name: /^save$/i }))
}

describe('editing an all-day event made in another zone', () => {
  it('opens on its own day', async () => {
    await open()
    expect(screen.getByRole('button', { name: 'Date January 8, 2026' })).toBeInTheDocument()
  })

  it('saves a title alone, with no time', async () => {
    const user = await open()
    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toEqual({ id: 'evt-1', title: 'Fair!' })
  })

  it('names the stored time as the one seen when the date moves', async () => {
    const user = await open()
    await moveTo(user, /January 20th, 2026/)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    expect(updateEventMock.mock.calls[0]![0]).toEqual({
      id: 'evt-1',
      startAt: local(20),
      endAt: local(20, 23, 59),
      allDay: true,
      timeSeen: aucklandDay(8),
    })
  })

  // Changed elsewhere to Jan 12: the edit is sent again, naming the time stored there.
  it('sends again over the stored time after a refusal', async () => {
    updateEventMock.mockResolvedValueOnce({
      error: TIME_CHANGED_ELSEWHERE,
      current: aucklandDay(12),
    })
    const user = await open()
    await moveTo(user, /January 20th, 2026/)

    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(2))
    expect(updateEventMock.mock.calls[1]![0]).toMatchObject({
      startAt: local(20),
      timeSeen: aucklandDay(12),
    })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })
})
