import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from '@/components/calendar/calendar-client'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'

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

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 7, sleep: 23 }))
// A Tuesday morning, local: the next full hour is 10:00.
const NOW = new Date(2026, 0, 6, 9, 22)
const TUESDAY_TEN = new Date(2026, 0, 6, 10, 0).toISOString()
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

async function choose(user: User, combobox: string, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: combobox }))
  await user.click(within(await screen.findByRole('listbox')).getByText(option))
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

    await user.type(within(dialog).getByLabelText('Title'), 'Swim')
    await user.click(within(dialog).getByRole('button', { name: 'Color: blue' }))
    await choose(user, 'Repeat', 'Weekly')
    await user.click(within(dialog).getByRole('button', { name: 'Thursday' }))
    await user.click(within(dialog).getByRole('button', { name: /^Ends on/ }))
    await user.click(await screen.findByRole('button', { name: /January 29/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Add a time' }))
    const target = within(dialog).getByLabelText('Weekly target')
    await user.clear(target)
    await user.type(target, '3')
    await choose(user, 'Remind me', '10 min before')
    await choose(user, 'Visibility', 'Friends')
    await user.type(within(dialog).getByRole('textbox', { name: 'Location' }), 'Pool')
    await user.click(within(dialog).getByRole('button', { name: 'Share location' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Description' }), 'Lanes')
    await user.click(within(dialog).getByRole('button', { name: 'Share description' }))
    await user.click(within(dialog).getByRole('button', { name: 'Add note' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Note 1 text' }), 'Towel')
    // Last: Fixed locks the time and the repeat rule.
    await user.click(within(dialog).getByRole('switch', { name: FIXED_SWITCH_LABEL }))

    const sent = await save(user, dialog)
    expect(sent).toEqual({
      id: expect.any(String),
      title: 'Swim',
      color: 'blue',
      location: 'Pool',
      description: 'Lanes',
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
      details: [expect.objectContaining({ kind: 'note', text: 'Towel' })],
      fixed: true,
      tracked: true,
      weeklyTarget: 3,
      remindMinutesBefore: 10,
      freq: 'weekly',
      weekdays: [2, 4],
      startMinutes: 600,
      durationMin: 60,
      anchorStartAt: TUESDAY_TEN,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      until: new Date(2026, 0, 29, 23, 59, 59, 999),
      slots: [{ slot: 1, startMinutes: 660, durationMin: 60 }],
    })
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
