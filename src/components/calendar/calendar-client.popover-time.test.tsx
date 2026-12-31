import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalendarEvent as LibraryCalendarEvent } from '@crawfordyoung/ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'
import { CalendarClient } from './calendar-client'

// The library popover's own Save can move the time before the app's dialog opens.
// The dialog must still hold that time to its rules: "untouched" means as stored,
// not as the popover handed it over.

const updateSeriesOccurrences = vi.hoisted(() => vi.fn())
const updateEvent = vi.hoisted(() => vi.fn())
const refresh = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@crawfordyoung/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@crawfordyoung/ui')>()),
  toast: { error: toastError },
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(), createDaySeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: vi.fn(),
  updateSeriesOccurrences,
  updateSeriesDay: vi.fn(),
}))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: ({ children }: { children: (nav: unknown) => React.ReactNode }) => (
    <>
      {children({
        view: 'week',
        anchor: new Date(2026, 0, 4),
        picked: null,
        goTo: vi.fn(),
        openDay: vi.fn(),
      })}
    </>
  ),
}))

// The real library chip, whose popover applies its edit to its own copy first.
vi.mock('@/components/calendar/client-week-calendar', async () => {
  const { CalendarEventChip } =
    await vi.importActual<typeof import('@crawfordyoung/ui')>('@crawfordyoung/ui')
  return {
    ClientWeekCalendar: ({
      events,
      onEventEdit,
    }: {
      events: readonly LibraryCalendarEvent[]
      onEventEdit: (event: LibraryCalendarEvent) => void
    }) => {
      const [shown, setShown] = React.useState(events[0]!)
      return (
        <CalendarEventChip
          event={shown}
          style={{}}
          onEdit={(event: LibraryCalendarEvent) => {
            setShown(event)
            onEventEdit(event)
          }}
        />
      )
    },
  }
})

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))
const NINE = new Date(2026, 0, 6, 9).toISOString()
const TEN = new Date(2026, 0, 6, 10).toISOString()
const NINE_NEXT_DAY = new Date(2026, 0, 7, 9).toISOString()
const SEVEN_NEXT_DAY = new Date(2026, 0, 7, 7).toISOString()
const NEXT_DAY = 'Ends the next day'
const SAME_TIME = "End time can't be the same as the start time."

function calendar(
  end: string,
  more: { readonly seriesId?: string; readonly fixed?: boolean } = {},
): React.ReactNode {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[
        {
          id: 'evt-1',
          title: 'Gym',
          start: NINE,
          end,
          status: 'pending',
          visibility: 'private',
          imported: false,
          ...more,
        },
      ]}
      wakeHour={8}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
    />
  )
}

type User = ReturnType<typeof userEvent.setup>

async function typeHour(user: User, name: RegExp, hour: string): Promise<void> {
  const field = screen.getByRole('spinbutton', { name })
  await user.clear(field)
  await user.type(field, hour)
  await user.tab()
}

/** Edit in the chip's popover, type the hours, Save: the app's dialog opens. */
async function editInPopover(
  user: User,
  hours: { readonly start?: string; readonly end?: string } = {},
): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: /Gym/ }))
  await user.click(await screen.findByRole('button', { name: 'Edit' }))
  if (hours.start !== undefined) await typeHour(user, /start hour/i, hours.start)
  if (hours.end !== undefined) await typeHour(user, /^end.*hour/i, hours.end)
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  return screen.findByRole('dialog', { name: 'Edit event' })
}

beforeEach(() => {
  vi.clearAllMocks()
  updateEvent.mockResolvedValue({ event: { id: 'evt-1' } })
})

afterEach(cleanup)

describe('CalendarClient: a time moved in the popover before the dialog opens', () => {
  it.each([
    ['a one-off set to end when it starts', TEN, undefined, { end: '09' }],
    ['a session of a series set to end when it starts', TEN, 's1', { end: '09' }],
    [
      'a day-long event whose move left no length',
      NINE_NEXT_DAY,
      undefined,
      { start: '10', end: '10' },
    ],
  ] as const)('refuses %s', async (_case, end, seriesId, hours) => {
    const user = userEvent.setup()
    render(calendar(end, { seriesId }))

    const dialog = await editInPopover(user, hours)

    expect(within(dialog).getByText(SAME_TIME)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it.each([
    ['ends when it starts', NINE],
    ['is a day long', NINE_NEXT_DAY],
  ])('saves an event that %s and was left alone, without its time', async (_case, end) => {
    const user = userEvent.setup()
    render(calendar(end))

    const dialog = await editInPopover(user)
    const title = within(dialog).getByLabelText(/title/i)
    await user.clear(title)
    await user.type(title, 'Swim')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    const sent = updateEvent.mock.calls[0]![0] as Record<string, unknown>
    expect(sent).toMatchObject({ id: 'evt-1', title: 'Swim' })
    expect(sent).not.toHaveProperty('startAt')
    expect(sent).not.toHaveProperty('endAt')
  })

  it('sends a time moved in the popover to a valid one', async () => {
    const user = userEvent.setup()
    render(calendar(TEN))

    const dialog = await editInPopover(user, { end: '11' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    expect(updateEvent.mock.calls[0]![0]).toMatchObject({
      startAt: NINE,
      endAt: new Date(2026, 0, 6, 11).toISOString(),
    })
  })

  it('sends an end moved before the start as one on the next day, and says so', async () => {
    const user = userEvent.setup()
    render(calendar(TEN))

    const dialog = await editInPopover(user, { end: '07' })
    expect(within(dialog).getByText(NEXT_DAY)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    expect(updateEvent.mock.calls[0]![0]).toMatchObject({ startAt: NINE, endAt: SEVEN_NEXT_DAY })
  })

  it.each([
    ['at the end', '10', 1],
    ['past the end', '14', 5],
  ])('moves the end along when only the start is typed, %s', async (_, start, hoursLater) => {
    const user = userEvent.setup()
    render(calendar(TEN))

    const dialog = await editInPopover(user, { start })
    expect(within(dialog).queryByText(NEXT_DAY)).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    const later = (instant: string): string =>
      new Date(Date.parse(instant) + hoursLater * 3_600_000).toISOString()
    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    expect(updateEvent.mock.calls[0]![0]).toMatchObject({ startAt: later(NINE), endAt: later(TEN) })
  })

  it('keeps an end typed before a typed start as one on the next day', async () => {
    const user = userEvent.setup()
    render(calendar(TEN))
    const dialog = await editInPopover(user, { start: '14', end: '07' })
    expect(within(dialog).getByText(NEXT_DAY)).toBeInTheDocument()
  })

  it('leaves the end of an event that runs over midnight', async () => {
    const user = userEvent.setup()
    render(calendar(SEVEN_NEXT_DAY))
    const dialog = await editInPopover(user, { start: '11' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    const [sent] = updateEvent.mock.calls[0]! as [{ readonly endAt?: string }]
    expect(sent.endAt ?? SEVEN_NEXT_DAY).toBe(SEVEN_NEXT_DAY)
  })

  it('leaves the end of an event over a day long that ends later in the day than it starts', async () => {
    const user = userEvent.setup()
    const tenNextDay = new Date(2026, 0, 7, 10).toISOString()
    render(calendar(tenNextDay))
    const dialog = await editInPopover(user, { start: '11' })
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    expect(updateEvent.mock.calls[0]![0]).toMatchObject({
      startAt: new Date(2026, 0, 6, 11).toISOString(),
      endAt: tenNextDay,
    })
  })

  it('sends no time for an event that ends when it starts, moved and put back', async () => {
    const user = userEvent.setup()
    render(calendar(NINE))

    const dialog = await editInPopover(user, { end: '11' })
    const end = within(dialog).getByRole('spinbutton', { name: 'End time hour' })
    await user.clear(end)
    await user.type(end, '09')
    await user.tab()
    expect(within(dialog).queryByText(SAME_TIME)).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(updateEvent).toHaveBeenCalledTimes(1))
    expect(updateEvent.mock.calls[0]![0]).not.toHaveProperty('endAt')
  })

  it('refuses it once all-day is off again, and not while it is on', async () => {
    const user = userEvent.setup()
    render(calendar(TEN))

    const dialog = await editInPopover(user, { end: '09' })
    const allDay = within(dialog).getByRole('switch', { name: 'All day' })
    await user.click(allDay)
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled()
    await user.click(allDay)

    expect(within(dialog).getByText(SAME_TIME)).toBeInTheDocument()
  })

  it('puts a fixed event back to its stored time when Fixed goes off and on', async () => {
    const user = userEvent.setup()
    render(calendar(TEN, { fixed: true }))

    const dialog = await editInPopover(user, { end: '09' })
    const fixed = within(dialog).getByRole('switch', { name: FIXED_SWITCH_LABEL })
    await user.click(fixed)
    expect(within(dialog).getByText(SAME_TIME)).toBeInTheDocument()
    await user.click(fixed)

    expect(within(dialog).queryByText(SAME_TIME)).toBeNull()
    expect(within(dialog).getByRole('spinbutton', { name: 'End time hour' })).toHaveValue('10')
  })

  it('keeps describing the time it opened with when the stored event changes meanwhile', async () => {
    const user = userEvent.setup()
    const { rerender } = render(calendar(SEVEN_NEXT_DAY))

    const dialog = await editInPopover(user)
    expect(within(dialog).getByText(NEXT_DAY)).toBeInTheDocument()
    rerender(calendar(TEN))

    expect(within(dialog).getByText(NEXT_DAY)).toBeInTheDocument()
  })
})
