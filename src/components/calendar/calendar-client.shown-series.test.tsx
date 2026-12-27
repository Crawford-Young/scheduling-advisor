import * as React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalendarEvent as LibraryCalendarEvent } from '@crawfordyoung/ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SERIES_EDIT_FAILED } from '@/lib/schemas/event-bulk'
import { CalendarClient } from './calendar-client'

// "All in series" says which series the page showed the event in
// (cybond-specs#57), so a save the Undo of a merge got ahead of is not applied
// to one of the series that were merged.

const updateSeriesOccurrences = vi.hoisted(() => vi.fn())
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
  updateEvent: vi.fn(),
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
// The library's grid, down to the popover's Edit action and a drop an hour later.
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({
    events,
    onEventEdit,
    onEventMove,
  }: {
    events: readonly LibraryCalendarEvent[]
    onEventEdit: (event: LibraryCalendarEvent) => void
    onEventMove: (event: LibraryCalendarEvent) => void
  }) => (
    <>
      <button type="button" onClick={() => onEventEdit(events[0]!)}>
        edit-chip
      </button>
      <button
        type="button"
        onClick={() =>
          onEventMove({
            ...events[0]!,
            start: '2026-01-06T10:00:00.000Z',
            end: '2026-01-06T11:00:00.000Z',
          })
        }
      >
        drop-chip
      </button>
    </>
  ),
}))

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))
const MERGED = 'series-merged'

function calendar(seriesId: string): React.JSX.Element {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[
        {
          id: 'evt-1',
          title: 'Gym',
          start: '2026-01-06T09:00:00.000Z',
          end: '2026-01-06T10:00:00.000Z',
          status: 'pending',
          visibility: 'private',
          imported: false,
          seriesId,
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

beforeEach(() => {
  vi.clearAllMocks()
  updateSeriesOccurrences.mockResolvedValue({ data: { count: 2 } })
})

afterEach(cleanup)

describe('CalendarClient: the series "All in series" was asked about', () => {
  async function edit(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'edit-chip' }))
    await user.type(await screen.findByRole('textbox', { name: /^title/i }), ' A')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
  }

  it('goes with an edit', async () => {
    const user = userEvent.setup()
    render(calendar(MERGED))
    await edit(user)
    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrences).toHaveBeenCalledWith(
        { eventId: 'evt-1', fields: { title: 'Gym A' } },
        MERGED,
      ),
    )
  })

  it('goes with a move', async () => {
    const user = userEvent.setup()
    render(calendar(MERGED))
    await user.click(screen.getByRole('button', { name: 'drop-chip' }))
    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() =>
      expect(updateSeriesOccurrences).toHaveBeenCalledWith(
        {
          eventId: 'evt-1',
          startAt: '2026-01-06T10:00:00.000Z',
          endAt: '2026-01-06T11:00:00.000Z',
          timeSeen: {
            startAt: '2026-01-06T09:00:00.000Z',
            endAt: '2026-01-06T10:00:00.000Z',
            allDay: false,
          },
        },
        MERGED,
      ),
    )
  })

  it('is the one the question was asked about, when the page refreshes behind it', async () => {
    const user = userEvent.setup()
    const view = render(calendar(MERGED))
    await edit(user)
    const all = await screen.findByRole('button', { name: 'All in series' })
    view.rerender(calendar('series-source'))
    await user.click(all)

    await waitFor(() =>
      expect(updateSeriesOccurrences).toHaveBeenCalledWith(expect.anything(), MERGED),
    )
  })

  it('a save the Undo got ahead of says to save again, and the next names the new series', async () => {
    updateSeriesOccurrences.mockResolvedValueOnce({ error: SERIES_EDIT_FAILED })
    const user = userEvent.setup()
    const view = render(calendar(MERGED))
    await edit(user)
    await user.click(await screen.findByRole('button', { name: 'All in series' }))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(SERIES_EDIT_FAILED))
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)

    view.rerender(calendar('series-source'))
    await edit(user)
    await user.click(await screen.findByRole('button', { name: 'All in series' }))
    await waitFor(() => expect(updateSeriesOccurrences).toHaveBeenCalledTimes(2))
    expect(updateSeriesOccurrences).toHaveBeenLastCalledWith(expect.anything(), 'series-source')
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})
