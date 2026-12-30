import * as React from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { moveEvents } from '@/server/actions/event-bulk'
import { CalendarClient } from './calendar-client'

// A drag works from the event its chip showed at the press. The write names that
// time as seen, whatever rows arrive before the release.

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
  readonly events: readonly StubEvent[]
  readonly resyncToken: number
  readonly onEventMove: (event: StubEvent) => void
}

const STEP_MS = 3_600_000
const later = (iso: string): string => new Date(Date.parse(iso) + STEP_MS).toISOString()

// The library's drag in miniature: the press holds the events as the grid draws
// them, and the release reports them an hour later. A dialog of its own, outside
// the grid in the page, stands for the question asked before a fixed event moves.
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({ events, resyncToken, onEventMove }: StubProps) => {
    const heldRef = React.useRef<readonly StubEvent[]>([])
    const drop = (): void => {
      for (const e of heldRef.current) {
        onEventMove({ ...e, start: later(e.start), end: later(e.end) })
      }
    }
    return (
      <div>
        <output>{resyncToken}</output>
        <button
          type="button"
          onPointerDown={() => {
            heldRef.current = events
          }}
          onPointerUp={(e) => {
            if (e.shiftKey) drop()
          }}
        >
          chips
        </button>
        {createPortal(
          <button type="button" onPointerDown={() => undefined} onClick={drop}>
            confirm
          </button>,
          document.body,
        )}
      </div>
    )
  },
}))

type Row = React.ComponentProps<typeof CalendarClient>['events'][number]

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 6, sleep: 22 }))
/** This day of January 2026 at this hour, on the viewer's clock. */
const january = (day: number, hour: number): string => new Date(2026, 0, day, hour).toISOString()

function row(id: string, startHour: number): Row {
  return {
    id,
    title: id,
    start: january(6, startHour),
    end: january(6, startHour + 1),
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

const FIRST = row('evt-1', 10)
const SECOND = row('evt-2', 14)
const timeSeen = ({ start, end }: Row): object => ({ startAt: start, endAt: end, allDay: false })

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

const chips = (): HTMLElement => screen.getByRole('button', { name: 'chips' })
const token = (): string => screen.getByRole('status').textContent ?? ''
// The stub's Shift marks a release that drops; without it the drop waits for `confirm`.
const release = (drops = true): Promise<void> =>
  act(async () => {
    fireEvent.pointerUp(chips(), { shiftKey: drops })
  })

const sentMoves = (): unknown =>
  (vi.mocked(moveEvents).mock.calls[0]![0] as { readonly moves: unknown }).moves

beforeEach(() => {
  vi.mocked(moveEvents).mockResolvedValue({ data: [] })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('a drag while the rows change', () => {
  it('names the times held at the press, for each event of the drag', async () => {
    const { rerender } = render(calendar([FIRST, SECOND]))
    fireEvent.pointerDown(chips())

    await act(async () => rerender(calendar([row('evt-1', 8), row('evt-2', 16)])))
    await release()

    expect(sentMoves()).toMatchObject([
      { id: 'evt-1', startAt: later(FIRST.start), timeSeen: timeSeen(FIRST) },
      { id: 'evt-2', startAt: later(SECOND.start), timeSeen: timeSeen(SECOND) },
    ])
  })

  it('names the held time of an event the new rows no longer have', async () => {
    const { rerender } = render(calendar([FIRST]))
    fireEvent.pointerDown(chips())

    await act(async () => rerender(calendar([])))
    await release()

    expect(sentMoves()).toMatchObject([{ id: 'evt-1', timeSeen: timeSeen(FIRST) }])
  })

  it('takes the new rows at the release, and at once after it', async () => {
    const { rerender } = render(calendar([FIRST]))
    fireEvent.pointerDown(chips())

    await act(async () => rerender(calendar([row('evt-1', 8)])))
    expect(token()).toBe('0')
    await release(false)
    expect(token()).toBe('1')

    await act(async () => rerender(calendar([row('evt-1', 9)])))
    expect(token()).toBe('2')
  })

  it('takes the new rows at once under another button, which starts no drag', async () => {
    const { rerender } = render(calendar([FIRST]))
    fireEvent.pointerDown(chips(), { button: 2 })

    await act(async () => rerender(calendar([row('evt-1', 8)])))

    expect(token()).toBe('1')
  })

  it('leaves the re-seed to the save of the drop, which brings its own', async () => {
    const { rerender } = render(calendar([FIRST]))
    fireEvent.pointerDown(chips())
    await act(async () => rerender(calendar([row('evt-1', 8)])))

    await release()

    // One bump: the one that follows the save's refresh.
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(token()).toBe('1')
  })

  it('keeps the held time through a question answered outside the grid', async () => {
    const { rerender } = render(calendar([FIRST]))
    fireEvent.pointerDown(chips())
    await act(async () => rerender(calendar([row('evt-1', 8)])))
    await release(false)

    const confirm = screen.getByRole('button', { name: 'confirm' })
    fireEvent.pointerDown(confirm)
    await act(async () => {
      fireEvent.pointerUp(confirm)
      fireEvent.click(confirm)
    })

    expect(sentMoves()).toMatchObject([{ id: 'evt-1', timeSeen: timeSeen(FIRST) }])
  })
})
