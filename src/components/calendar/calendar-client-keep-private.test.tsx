import * as React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CalendarClient } from './calendar-client'

// "Keep private" through the page's client and the real edit dialog: what was
// chosen in the open dialog is what the save sends, whatever a refresh brings.

const mocks = vi.hoisted(() => ({ updateEvent: vi.fn() }))

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: mocks.updateEvent,
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({ moveEvents: vi.fn() }))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({
    events,
    onEventEdit,
  }: {
    events: readonly { readonly id: string }[]
    onEventEdit: (event: unknown) => void
  }) => (
    <button type="button" onClick={() => onEventEdit(events[0])}>
      trigger-edit
    </button>
  ),
}))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: ({ children }: { children: (nav: unknown) => React.ReactNode }) => (
    <>
      {children({
        view: 'week',
        anchor: new Date(2027, 0, 19),
        picked: null,
        goTo: vi.fn(),
        openDay: vi.fn(),
      })}
    </>
  ),
}))

beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  mocks.updateEvent.mockReset().mockResolvedValue({ data: {} })
})

afterEach(cleanup)

type Events = React.ComponentProps<typeof CalendarClient>['events']

const MOVED: Events[number] = {
  id: 'evt-1',
  title: 'Swim',
  start: '2027-01-19T16:00:00.000Z',
  end: '2027-01-19T17:00:00.000Z',
  status: 'pending',
  visibility: 'private',
  imported: true,
  offerKeepPrivate: true,
}

function calendar(events: Events): React.JSX.Element {
  return (
    <CalendarClient
      date="2027-01-19"
      events={events}
      wakeHour={8}
      sleepHour={22}
      dayWindows={Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))}
      use24h={false}
      defaultVisibility="private"
    />
  )
}

describe('CalendarClient with the edit dialog: Keep private', () => {
  it.each<[string, Events[number]]>([
    ['at friends', { ...MOVED, visibility: 'friends', offerKeepPrivate: false }],
    ['with no offer', { ...MOVED, offerKeepPrivate: false }],
  ])('sends private for a press when a refresh brings the row in %s', async (_how, refreshed) => {
    const user = userEvent.setup()
    const { rerender } = render(calendar([MOVED]))
    await user.click(screen.getByRole('button', { name: 'trigger-edit' }))
    const press = await screen.findByRole('button', { name: 'Keep private' })
    await user.click(press)

    rerender(calendar([refreshed]))

    expect(screen.getByRole('combobox', { name: 'Visibility' })).toHaveTextContent('Private')
    expect(screen.getByRole('button', { name: 'Keep private' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await user.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledTimes(1))
    expect(mocks.updateEvent.mock.lastCall![0]).toMatchObject({
      id: 'evt-1',
      visibility: 'private',
    })
  })
})
