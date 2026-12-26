import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real dialog on purpose: what a draft shows when it comes back is the
// dialog's work, and a mocked dialog can't see it.
const { updateEventMock, updateSeriesOccurrencesMock } = vi.hoisted(() => ({
  updateEventMock: vi.fn(),
  updateSeriesOccurrencesMock: vi.fn(),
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
  moveEvents: vi.fn(),
  updateSeriesOccurrences: updateSeriesOccurrencesMock,
  updateSeriesDay: vi.fn(),
}))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: (props: { readonly children: (nav: unknown) => React.ReactNode }) => (
    <div>
      {props.children({
        view: 'week',
        anchor: new Date(2026, 2, 8),
        picked: null,
        expandedDate: undefined,
        goTo: vi.fn(),
        openDay: vi.fn(),
        onExpandedDayChange: vi.fn(),
      })}
    </div>
  ),
}))
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: (props: {
    readonly events: readonly unknown[]
    readonly onEventEdit: (event: unknown) => void
  }) => (
    <button type="button" onClick={() => props.onEventEdit(props.events[0])}>
      Open the event
    </button>
  ),
}))

import { CalendarClient } from '@/components/calendar/calendar-client'

const ROW = {
  id: 'e1',
  title: 'Early shift',
  // 01:30 EST to 03:00 EDT on New York's spring-forward day.
  start: '2026-03-08T06:30:00.000Z',
  end: '2026-03-08T07:00:00.000Z',
  status: 'pending' as const,
  visibility: 'private' as const,
  seriesId: 's1',
  imported: false,
}

type User = ReturnType<typeof userEvent.setup>

async function typeHour(user: User, name: string, hour: string): Promise<void> {
  const field = await screen.findByRole('spinbutton', { name })
  await user.clear(field)
  await user.type(field, `${hour}{Enter}`)
}

async function shownTimes(): Promise<string> {
  await screen.findByRole('spinbutton', { name: 'Start time hour' })
  const read = (name: string): string =>
    screen.getByRole<HTMLInputElement>('spinbutton', { name }).value
  return (
    `${read('Start time hour')}:${read('Start time minute')}-` +
    `${read('End time hour')}:${read('End time minute')}`
  )
}

async function saveAndAnswer(user: User, answer: string): Promise<void> {
  await user.click(screen.getByRole('button', { name: /^save$/i }))
  await screen.findByText('This event repeats')
  await user.click(screen.getByRole('button', { name: answer }))
}

describe('CalendarClient: a draft with a time the day skips', () => {
  const zone = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'America/New_York'
    updateEventMock.mockReset()
    updateSeriesOccurrencesMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    if (zone === undefined) delete process.env['TZ']
    else process.env['TZ'] = zone
  })

  it.each(['Cancel', 'This event'])(
    'comes back as typed after "%s", and "This event" still saves nothing',
    async (answer) => {
      const user = userEvent.setup()
      render(
        <CalendarClient
          wakeHour={7}
          sleepHour={23}
          dayWindows={[]}
          use24h
          defaultVisibility="private"
          events={[ROW]}
        />,
      )
      await user.click(await screen.findByRole('button', { name: 'Open the event' }))
      await typeHour(user, 'Start time hour', '02')
      await typeHour(user, 'End time hour', '03')
      await saveAndAnswer(user, answer)
      expect(await shownTimes()).toBe('02:30-03:00')
      expect(screen.queryByText('Ends the next day')).not.toBeInTheDocument()

      await saveAndAnswer(user, 'This event')
      expect(await shownTimes()).toBe('02:30-03:00')
      expect(updateEventMock).not.toHaveBeenCalled()
      expect(updateSeriesOccurrencesMock).not.toHaveBeenCalled()
    },
  )
})
