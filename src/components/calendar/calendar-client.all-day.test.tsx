import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@/lib/ui'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'

// The real dialog on purpose: which times a save sends is its work too.
const { updateEventMock, updateDayMock, updateSeriesMock, moveEventsMock } = vi.hoisted(() => ({
  updateEventMock: vi.fn(),
  updateDayMock: vi.fn(),
  updateSeriesMock: vi.fn(),
  moveEventsMock: vi.fn(),
}))

vi.mock('next/navigation', async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: updateEventMock,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(), createDaySeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: moveEventsMock,
  updateSeriesOccurrences: updateSeriesMock,
  updateSeriesDay: updateDayMock,
}))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: (props: { readonly children: (nav: unknown) => React.ReactNode }) => (
    <div>
      {props.children({
        view: 'week',
        anchor: new Date(2026, 0, 5),
        picked: null,
        expandedDate: undefined,
        goTo: vi.fn(),
        openDay: vi.fn(),
        onExpandedDayChange: vi.fn(),
      })}
    </div>
  ),
}))

const MS_PER_DAY = 86_400_000
const twoDaysOn = (iso: string): string => new Date(Date.parse(iso) + 2 * MS_PER_DAY).toISOString()

vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: (props: {
    readonly events: readonly CalendarEvent[]
    readonly onEventClick: (event: CalendarEvent, info: { source: CalendarEvent }) => void
    readonly onEventMove: (event: CalendarEvent) => void
  }) => {
    const [event] = props.events
    const { start, end } = event!
    return (
      <>
        <output aria-label="drawn">{`${start} ${end}`}</output>
        <button type="button" onClick={() => props.onEventClick(event!, { source: event! })}>
          Open the event
        </button>
        <button
          type="button"
          onClick={() =>
            props.onEventMove({ ...event!, start: twoDaysOn(start), end: twoDaysOn(end) })
          }
        >
          Move two days on
        </button>
      </>
    )
  },
}))

import { CalendarClient } from '@/components/calendar/calendar-client'

type Props = React.ComponentProps<typeof CalendarClient>

// Monday January 5, stored as New York's day.
const ROW = {
  id: 'e1',
  title: 'Conference',
  start: '2026-01-05T05:00:00.000Z',
  end: '2026-01-06T04:59:00.000Z',
  allDay: true,
  status: 'pending' as const,
  visibility: 'private' as const,
  seriesId: null as string | null,
  imported: false,
}
const STORED = { startAt: ROW.start, endAt: ROW.end, allDay: true }
const LINK = {
  title: 'Conference',
  href: '/events/s1',
  words: 'Every week',
  timeZone: 'America/New_York',
  hasVariants: true,
  times: [{ weekday: 1, slot: 0, startMinutes: 0 }],
}

type User = ReturnType<typeof userEvent.setup>

function renderCalendar(row: typeof ROW = ROW): User {
  render(
    <CalendarClient
      wakeHour={7}
      sleepHour={23}
      dayWindows={[]}
      use24h
      defaultVisibility="private"
      events={[row]}
      seriesInfo={{ s1: LINK } as unknown as Props['seriesInfo']}
    />,
  )
  return userEvent.setup()
}

async function retitle(user: User): Promise<void> {
  await user.click(await screen.findByRole('button', { name: 'Open the event' }))
  const title = await screen.findByRole('textbox', { name: /title/i })
  await user.clear(title)
  await user.type(title, 'Expo')
}

const save = (user: User): Promise<void> =>
  user.click(screen.getByRole('button', { name: /^save$/i }))

const zone = process.env['TZ']

beforeEach(() => {
  process.env['TZ'] = 'America/Chicago'
  for (const mock of [updateEventMock, updateDayMock, updateSeriesMock, moveEventsMock])
    mock.mockReset().mockResolvedValue({ id: 'e1', count: 1 })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  if (zone === undefined) delete process.env['TZ']
  else process.env['TZ'] = zone
})

describe('CalendarClient: an all-day event made in another zone', () => {
  it('is drawn on its own day', async () => {
    renderCalendar()
    expect(await screen.findByLabelText('drawn')).toHaveTextContent(
      '2026-01-05T06:00:00.000Z 2026-01-06T05:59:00.000Z',
    )
  })

  it('opens on its own date, and a new title alone sends no time', async () => {
    const user = renderCalendar()
    await retitle(user)
    expect(screen.getByRole('dialog')).toHaveTextContent(/January 5|Jan 5/)
    await save(user)
    await waitFor(() => expect(updateEventMock).toHaveBeenCalledTimes(1))
    const [sent] = updateEventMock.mock.calls[0]!
    expect(sent).toMatchObject({ id: 'e1', title: 'Expo' })
    expect(sent).not.toHaveProperty('startAt')
    expect(sent).not.toHaveProperty('endAt')
    expect(sent).not.toHaveProperty('timeSeen')
  })

  it('moves to whole days here, naming the stored time as the one seen', async () => {
    const user = renderCalendar()
    await user.click(await screen.findByRole('button', { name: 'Move two days on' }))
    await waitFor(() => expect(moveEventsMock).toHaveBeenCalledTimes(1))
    expect(moveEventsMock).toHaveBeenCalledWith({
      moves: [
        {
          id: 'e1',
          startAt: '2026-01-07T06:00:00.000Z',
          endAt: '2026-01-08T05:59:00.000Z',
          timeSeen: STORED,
        },
      ],
    })
  })

  it('moves all in its series by whole days from the stored time', async () => {
    const user = renderCalendar({ ...ROW, seriesId: 's1' })
    await user.click(await screen.findByRole('button', { name: 'Move two days on' }))
    await user.click(await screen.findByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      startAt: '2026-01-07T05:00:00.000Z',
      endAt: '2026-01-08T04:59:00.000Z',
      timeSeen: STORED,
    })
  })

  it.each([
    ['another date', false],
    ['a series the page has no words for', true],
  ])('does the same for %s given in the form', async (_, unnamed) => {
    if (unnamed) process.env['TZ'] = 'America/New_York'
    // The date picker opens on today's month.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-05T15:00:00.000Z') })
    const user = renderCalendar({ ...ROW, seriesId: unnamed ? 's2' : 's1' })
    await user.click(await screen.findByRole('button', { name: 'Open the event' }))
    await user.click(await screen.findByRole('button', { name: 'Date January 5, 2026' }))
    const grid = await screen.findByRole('grid', { name: 'January 2026' })
    await user.click(within(grid).getByText('6'))
    await save(user)
    await user.click(await screen.findByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesMock).toHaveBeenCalledTimes(1))
    expect(updateSeriesMock.mock.calls[0]![0]).toMatchObject({
      startAt: '2026-01-06T05:00:00.000Z',
      endAt: '2026-01-07T04:59:00.000Z',
      allDay: true,
      timeSeen: STORED,
    })
  })

  it('offers the weekday its series runs it on, also where the day starts earlier', async () => {
    // Midnight of January 5 in Tokyo is still Sunday in New York.
    process.env['TZ'] = 'Asia/Tokyo'
    // Saved again elsewhere since, on the same day.
    const current = { ...STORED, endAt: '2026-01-06T04:58:00.000Z' }
    updateDayMock.mockResolvedValueOnce({ error: TIME_CHANGED_ELSEWHERE, current })
    const user = renderCalendar({ ...ROW, seriesId: 's1' })
    await retitle(user)
    await save(user)
    await user.click(await screen.findByRole('button', { name: /every monday/i }))
    await waitFor(() => expect(updateDayMock).toHaveBeenCalledTimes(2))
    expect(updateDayMock.mock.calls[0]![0]).toMatchObject({ title: 'Expo', timeSeen: STORED })
    expect(updateDayMock.mock.calls[1]![0]).toMatchObject({ title: 'Expo', timeSeen: current })
    expect(updateDayMock.mock.calls[1]![0]).not.toHaveProperty('startAt')
  })
})
