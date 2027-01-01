import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from '@/components/calendar/calendar-client'
import {
  choose,
  DAY_WINDOWS,
  everyFieldSent,
  fillEveryField,
  NOW,
} from '../../../tests/fixtures/one-add-form'

// cybond-specs#87: there is one thing to add, an event. A repeating, tracked
// series set up through the Add button sends every field the old habit form
// could set, as that form sent it.

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const mockCreateSeries = vi.hoisted(() => vi.fn())
const mockRefresh = vi.hoisted(() => vi.fn())

vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: mockCreateSeries }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({ moveEvents: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh, replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  WeekCalendarView: () => null,
}))

const WAIT = { timeout: 5000 }

type User = ReturnType<typeof userEvent.setup>

async function openForm(user: User): Promise<HTMLElement> {
  render(
    <CalendarClient
      date="2026-01-05"
      events={[]}
      wakeHour={7}
      sleepHour={23}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
    />,
  )
  await user.click(screen.getByRole('button', { name: 'Add' }))
  return screen.findByRole('dialog')
}

async function save(user: User, dialog: HTMLElement): Promise<Record<string, unknown>> {
  await user.click(within(dialog).getByRole('button', { name: /^save$/i }))
  await vi.waitFor(() => expect(mockCreateSeries).toHaveBeenCalledTimes(1), WAIT)
  return mockCreateSeries.mock.calls[0]![0] as Record<string, unknown>
}

describe('CalendarClient: a repeating, tracked series from the Add button', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(NOW)
    mockCreateSeries.mockReset().mockResolvedValue({ data: { id: 'series-1' } })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('sends every field of a weekly series as the habit form did', async () => {
    const user = userEvent.setup()
    const dialog = await openForm(user)

    await fillEveryField(user, dialog)

    expect(await save(user, dialog)).toEqual(everyFieldSent())
  }, 30_000)

  it('sends an all-day monthly series on the nth weekday as the habit form did', async () => {
    const user = userEvent.setup()
    const dialog = await openForm(user)

    await user.type(within(dialog).getByLabelText('Title'), 'Review')
    await user.click(within(dialog).getByRole('switch', { name: 'All day' }))
    await choose(user, 'Repeat', 'Monthly')
    await choose(user, 'Monthly mode', 'On the Nth weekday')

    const sent = await save(user, dialog)
    expect(sent).toMatchObject({
      title: 'Review',
      tracked: true,
      weeklyTarget: 1,
      freq: 'monthly',
      nthOrdinal: 1,
      nthWeekday: 2,
      // A series has no all-day field: it is a rule over the whole day.
      startMinutes: 0,
      durationMin: 1439,
      visibility: 'private',
      fixed: false,
      until: null,
    })
    expect(sent.dayOfMonth).toBeUndefined()
  }, 30_000)

  it('sends a yearly series from the date', async () => {
    const user = userEvent.setup()
    const dialog = await openForm(user)

    await user.type(within(dialog).getByLabelText('Title'), 'Checkup')
    await choose(user, 'Repeat', 'Yearly')

    expect(await save(user, dialog)).toMatchObject({
      freq: 'yearly',
      month: 1,
      dayOfMonth: 6,
      tracked: true,
      weeklyTarget: 1,
    })
  }, 30_000)
})
