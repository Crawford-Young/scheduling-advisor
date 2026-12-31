import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { moveEvents } from '@/server/actions/event-bulk'
import { CalendarClient } from './calendar-client'

// The library drops a chip at the top of its quarter-hour row and moves the rest
// of a selection by as much. A sideways drag must not change anybody's time.

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }),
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
  updateSeriesOccurrences: vi.fn(),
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

interface StubEvent {
  readonly id: string
  readonly start: string
  readonly end: string
}
interface StubProps {
  readonly resyncToken: number
  readonly onEventMove: (event: StubEvent) => void
  readonly onEventResize: (event: StubEvent) => void
}

const drop = vi.hoisted(() => ({ events: [] as readonly StubEvent[], resize: false }))

vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({ resyncToken, onEventMove, onEventResize }: StubProps) => (
    <div>
      <output>{resyncToken}</output>
      <button
        type="button"
        onClick={() => drop.events.forEach(drop.resize ? onEventResize : onEventMove)}
      >
        drop
      </button>
    </div>
  ),
}))

type Row = React.ComponentProps<typeof CalendarClient>['events'][number]

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 6, sleep: 22 }))
/** This day of January 2026 at this hour, on the viewer's clock. */
const january = (day: number, hour: number, minute = 0): string =>
  new Date(2026, 0, day, hour, minute).toISOString()

function row(id: string, start: string, end: string): Row {
  return {
    id,
    title: id,
    start,
    end,
    location: null,
    description: null,
    color: 'green',
    status: 'pending',
    imported: false,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  }
}

function calendar(events: Row[]): React.ReactElement {
  return (
    <CalendarClient
      date="2026-01-04"
      events={events}
      wakeHour={6}
      sleepHour={22}
      dayWindows={DAY_WINDOWS}
      use24h
      defaultVisibility="private"
      shareDetailsByDefault={false}
    />
  )
}

const AT_TEN_PAST = row('ten-past', january(6, 9, 10), january(6, 9, 40))
const NOON = row('noon', january(8, 12), january(8, 13))

const token = (): string => screen.getByRole('status').textContent ?? ''

async function release(events: readonly StubEvent[], resize = false): Promise<void> {
  drop.events = events
  drop.resize = resize
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'drop' }))
  })
}

const sentMoves = (): unknown =>
  (vi.mocked(moveEvents).mock.calls[0]![0] as { readonly moves: unknown }).moves

beforeEach(() => {
  vi.mocked(moveEvents).mockResolvedValue({ data: [] })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('a drag that changes only the day', () => {
  it('keeps the time of day of the dragged event and of the rest of the selection', async () => {
    render(calendar([AT_TEN_PAST, NOON]))
    await release([
      { id: 'ten-past', start: january(7, 9), end: january(7, 9, 30) },
      { id: 'noon', start: january(9, 11, 50), end: january(9, 12, 50) },
    ])

    expect(sentMoves()).toMatchObject([
      { id: 'ten-past', startAt: january(7, 9, 10), endAt: january(7, 9, 40) },
      { id: 'noon', startAt: january(9, 12), endAt: january(9, 13) },
    ])
  })

  it('saves and asks nothing for an off-quarter chip let go in its own row and day', async () => {
    render(calendar([{ ...AT_TEN_PAST, seriesId: 'series-1' }]))
    await release([{ id: 'ten-past', start: january(6, 9), end: january(6, 9, 30) }])

    expect(moveEvents).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(token()).toBe('1')
  })

  it('still takes a new time from a drag up or down', async () => {
    render(calendar([AT_TEN_PAST]))
    await release([{ id: 'ten-past', start: january(7, 9, 15), end: january(7, 9, 45) }])

    expect(sentMoves()).toMatchObject([{ startAt: january(7, 9, 15), endAt: january(7, 9, 45) }])
  })

  it('still takes a start pulled up to the quarter hour', async () => {
    render(calendar([AT_TEN_PAST]))
    await release([{ id: 'ten-past', start: january(6, 9), end: january(6, 9, 40) }], true)

    expect(sentMoves()).toMatchObject([{ startAt: january(6, 9), endAt: january(6, 9, 40) }])
  })
})
