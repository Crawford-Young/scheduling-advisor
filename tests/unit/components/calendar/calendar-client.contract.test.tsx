import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CalendarClient } from '@/components/calendar/calendar-client'
import { WeekCalendarView } from '@/lib/ui'

// ── Contract tests against the REAL @/lib/ui WeekCalendarView ────────────────
//
// These tests deliberately do NOT mock WeekCalendarView. They exercise the
// actual library chip popover to prove the app is wired to the component's REAL
// event contract:
//   • clicking a chip opens the library popover (Edit + Delete affordances);
//   • the popover's Edit action fires onEventEdit, which opens the app-owned
//     EventFormDialog; its Save persists the finished edit via updateEvent;
//   • the popover's Delete opens the app confirm dialog → deleteEvent;
//   • the library's own week-nav arrow fires onWeekChange → router.replace;
//   • bumping resyncToken re-seeds the library's internal state in place.
//
// Only the server actions and the router are mocked.

const updateEventMock = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { id: 'e1' } }))
const createEventMock = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { id: 'e1' } }))
const deleteEventMock = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { success: true } }))
const refreshMock = vi.hoisted(() => vi.fn())
const replaceMock = vi.hoisted(() => vi.fn())
const pushMock = vi.hoisted(() => vi.fn())

// Full-day per-day windows (fractional hours) so the 9am event stays in view.
const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 0, sleep: 24 }))

vi.mock('@/server/actions/events', () => ({
  createEvent: createEventMock,
  updateEvent: updateEventMock,
  deleteEvent: deleteEventMock,
}))
// A7: CalendarClient now imports createSeries — mock it so this real-library
// tree never pulls in the real 'use server' module (and its auth() import
// chain) merely by importing CalendarClient. No test here exercises series
// routing; that is covered in the mocked-lib (co-located) and unit trees.
vi.mock('@/server/actions/series', () => ({
  createSeries: vi.fn().mockResolvedValue({ data: { id: 'series-1' } }),
}))
// cybond-specs#19: the same holds for the bulk create and the multi-select
// actions (CalendarClient and its real SelectionToolbar import them).
vi.mock('@/server/actions/chat-mutations', () => ({
  createEvents: vi.fn().mockResolvedValue({ data: [] }),
}))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: vi.fn().mockResolvedValue({ data: [] }),
  editEvents: vi.fn().mockResolvedValue({ data: [] }),
  deleteEvents: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, replace: replaceMock, push: pushMock }),
}))

const events = [
  {
    id: 'e1',
    title: 'Morning run',
    start: '2026-01-05T09:00:00.000Z',
    end: '2026-01-05T10:00:00.000Z',
    color: null,
    status: 'pending' as const,
    visibility: 'private' as const,
    imported: false,
  },
]

// A Week URL's date is its window's first day (#754): Sun 4 – Sat 10 Jan, the
// morning run's week.
function renderClient(date = '2026-01-04'): void {
  render(
    <CalendarClient
      view="week"
      date={date}
      events={events}
      wakeHour={0}
      sleepHour={24}
      dayWindows={DAY_WINDOWS}
      use24h={false}
      defaultVisibility="private"
    />,
  )
}

describe('CalendarClient — library contract (real WeekCalendarView)', () => {
  beforeEach(() => {
    updateEventMock.mockClear()
    updateEventMock.mockResolvedValue({ data: { id: 'e1' } })
    createEventMock.mockClear()
    deleteEventMock.mockClear()
    refreshMock.mockClear()
    replaceMock.mockClear()
    pushMock.mockClear()
  })

  it('clicking a chip opens the library popover with Edit and Delete affordances', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: /Morning run/i }))

    expect(await screen.findByRole('button', { name: /^Edit$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Delete$/i })).toBeInTheDocument()
  })

  it('editing via the popover Edit opens the app-owned EventFormDialog seeded from the event', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: /Morning run/i }))
    await user.click(await screen.findByRole('button', { name: /^Edit$/i }))

    // onEventEdit wiring is proven end-to-end here: the real popover Edit action
    // opens the app-owned EventFormDialog (real library component) with the
    // event's current title seeded. The Save → updateEvent persistence chain is
    // covered against the real dialog in calendar-client.test.tsx (unit tree).
    const titleInput = await screen.findByLabelText('Title')
    expect(titleInput).toHaveValue('Morning run')
  })

  it('deleting via the popover opens the app confirm dialog and calls deleteEvent', async () => {
    const user = userEvent.setup()
    renderClient()

    await user.click(screen.getByRole('button', { name: /Morning run/i }))
    await user.click(await screen.findByRole('button', { name: /^Delete$/i }))

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: /^Delete$/i }))

    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'e1' }))
  })

  it('renders and fires the Duplicate action on the chip popover (onEventDuplicate wired)', async () => {
    const user = userEvent.setup()
    renderClient()

    // The real chip popover renders a Duplicate action because onEventDuplicate
    // is provided; firing it only sets createRequest (no server write).
    //
    // The create popover's on-screen reopen from THIS click is NOT asserted
    // here: happy-dom flushes the triggering click synchronously, so the
    // just-mounted Radix dismissable layer treats that same click as an outside
    // interaction and fires onCreateRequestDismiss immediately (observed), which
    // clears createRequest and closes the popover. In a real browser the
    // pointerdown completes before the layer mounts, so it stays open. This is a
    // test-env event-timing artifact — real-render reopen FROM Duplicate is
    // deferred to user QA round 3 (Preview Gate precedent). The reopen render
    // itself, decoupled from the click, is covered in the next test.
    await user.click(screen.getByRole('button', { name: /Morning run/i }))
    await user.click(await screen.findByRole('button', { name: /^Duplicate$/i }))

    expect(createEventMock).not.toHaveBeenCalled()
    expect(deleteEventMock).not.toHaveBeenCalled()
  })

  it('reopens the real create popover from a createRequest transition, seeded from the draft', async () => {
    // A null→non-null createRequest transition (what CalendarClient produces on
    // Duplicate — no activity picker, no activityId since habits slice 2) opens
    // the REAL create popover, seeded from the slot and `draft`. Driven via
    // rerender so the open is decoupled from any click (see the artifact note
    // above), proving the reopen renders in this environment.
    const props = {
      defaultWeekStart: '2026-01-04',
      events: [],
      hourStart: 0,
      hourCount: 24,
      dayWindows: DAY_WINDOWS,
      onCreateRequestDismiss: () => {},
      onEventCreate: () => {},
    }
    const { rerender } = render(<WeekCalendarView {...props} createRequest={null} />)
    rerender(
      <WeekCalendarView
        {...props}
        createRequest={{
          slot: { start: '2026-01-05T09:00:00.000Z', end: '2026-01-05T10:00:00.000Z' },
          draft: { title: 'Duplicated run' },
        }}
      />,
    )

    // draft.title seeds the real popover's title field.
    expect(await screen.findByDisplayValue('Duplicated run')).toBeInTheDocument()
  })

  it("the header's Next week moves the controlled grid and writes ?view=&date=", async () => {
    const user = userEvent.setup()
    renderClient()

    expect(screen.getByRole('button', { name: 'Sun 4' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next week' }))

    // The window moves seven days: Sun 11 – Sat 17 Jan.
    expect(await screen.findByRole('button', { name: 'Sun 11' })).toBeInTheDocument()
    expect(replaceMock).toHaveBeenCalledWith('?view=week&date=2026-01-11', { scroll: false })
  })

  // #754: the library draws the rolling window from its first day, never from
  // that day's Sunday (`weekAlign="date"`).
  describe('the rolling week window', () => {
    /** The grid's day header buttons ("Fri 11"), left to right. */
    function columnDays(): string[] {
      return within(screen.getByTestId('week-calendar'))
        .getAllByRole('button', { name: /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d+$/ })
        .map((button) => button.getAttribute('aria-label') ?? button.textContent ?? '')
    }

    it('starts its seven columns on a Friday window start, and Next moves them 7 days', async () => {
      const user = userEvent.setup()
      renderClient('2026-12-11')
      expect(columnDays()).toEqual([
        'Fri 11',
        'Sat 12',
        'Sun 13',
        'Mon 14',
        'Tue 15',
        'Wed 16',
        'Thu 17',
      ])
      expect(screen.getByRole('button', { name: /^Choose date/ })).toHaveTextContent(
        'Dec 11 – 17, 2026',
      )
      await user.click(screen.getByRole('button', { name: 'Next week' }))
      expect(await screen.findByRole('button', { name: 'Fri 18' })).toBeInTheDocument()
      expect(columnDays()[6]).toBe('Thu 24')
      expect(replaceMock).toHaveBeenLastCalledWith('?view=week&date=2026-12-18', { scroll: false })
    })

    describe('across a DST change (America/New_York)', () => {
      beforeEach(() => {
        vi.stubEnv('TZ', 'America/New_York')
      })

      afterEach(() => {
        vi.unstubAllEnvs()
      })

      // 8 Mar 2026 is 23 hours long, 1 Nov 2026 is 25.
      it.each([
        ['2026-03-07', ['Sat 7', 'Sun 8', 'Mon 9', 'Tue 10', 'Wed 11', 'Thu 12', 'Fri 13']],
        ['2026-10-31', ['Sat 31', 'Sun 1', 'Mon 2', 'Tue 3', 'Wed 4', 'Thu 5', 'Fri 6']],
      ])('draws seven distinct local days from %s', (date, days) => {
        renderClient(date)
        expect(columnDays()).toEqual(days)
      })
    })
  })

  // #759: the shaded sleeping hours take a create like any other hour, so a
  // press at 02:00 under the shading reaches the app's onEventCreate.
  it('with the sleeping hours shown, a press at 02:00 under the shading creates an event at 02:00', async () => {
    const user = userEvent.setup()
    const wakeHour = 7
    const sleepHour = 23
    render(
      <CalendarClient
        view="day"
        date="2026-01-05"
        events={[]}
        wakeHour={wakeHour}
        sleepHour={sleepHour}
        dayWindows={Array.from({ length: 7 }, () => ({ wake: wakeHour, sleep: sleepHour }))}
        use24h={false}
        defaultVisibility="private"
      />,
    )
    await user.click(screen.getByRole('switch', { name: 'Show sleeping hours' }))

    const grid = screen.getByTestId('week-calendar')
    const column = grid.querySelector('div:has(> [data-drag-cell])')!
    // The full day: row 0 is 00:00, and the first band shades 00:00 to wake.
    const twoAm = column.querySelectorAll(':scope > [data-drag-cell]')[2]!
    const band = within(column as HTMLElement).getAllByTestId('sleep-region')[0]!
    expect(band.style.pointerEvents).toBe('none')
    expect(band).toHaveAttribute('aria-hidden', 'true')

    fireEvent.pointerDown(twoAm, { pointerId: 1, pointerType: 'mouse' })
    fireEvent.pointerUp(twoAm, { pointerId: 1, pointerType: 'mouse' })
    const form = await screen.findByRole('dialog', { name: 'New event' })
    await user.type(within(form).getByLabelText('Event title'), 'Night feed')
    await user.click(within(form).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    const created = createEventMock.mock.calls[0]![0] as { startAt: string }
    expect(new Date(created.startAt).getHours()).toBe(2)
    expect(new Date(created.startAt).getMinutes()).toBe(0)
  })

  // ui 0.50.0 sends an inline all-day create as [00:00, next day's 00:00); the
  // app stores an all-day day as its own local 00:00–23:59 (EventFormDialog,
  // the Google import), so the end never reaches into the next day.
  it("an inline all-day create is stored as the day's local 00:00–23:59", async () => {
    const user = userEvent.setup()
    render(
      <CalendarClient
        view="day"
        date="2026-01-05"
        events={[]}
        wakeHour={0}
        sleepHour={24}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="private"
      />,
    )
    const grid = screen.getByTestId('week-calendar')
    const column = grid.querySelector('div:has(> [data-drag-cell])')!
    const nineAm = column.querySelectorAll(':scope > [data-drag-cell]')[9]!

    fireEvent.pointerDown(nineAm, { pointerId: 1, pointerType: 'mouse' })
    fireEvent.pointerUp(nineAm, { pointerId: 1, pointerType: 'mouse' })
    const form = await screen.findByRole('dialog', { name: 'New event' })
    await user.type(within(form).getByLabelText('Event title'), 'Holiday')
    await user.click(within(form).getByLabelText('All day'))
    await user.click(within(form).getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    expect(createEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Holiday',
        allDay: true,
        startAt: new Date(2026, 0, 5, 0, 0).toISOString(),
        endAt: new Date(2026, 0, 5, 23, 59).toISOString(),
      }),
    )
  })

  // #761: hidden sleeping hours hold the grid to wake..bedtime (`fixedWindow`,
  // ui 0.49.0). An event in the sleeping hours, Sleep included, never stretches
  // it; one crossing bedtime is drawn cut at the edge. Shown, the whole day is
  // back and every event with it.
  describe('the wake-to-bedtime window', () => {
    const WAKE = 7
    const BEDTIME = 23
    const AWAKE_HOURS = BEDTIME - WAKE
    const HOURS_PER_DAY = 24

    function at(day: number, hour: number, minute = 0): string {
      return new Date(2026, 0, day, hour, minute).toISOString()
    }

    function timed(id: string, title: string, start: string, end: string) {
      return {
        id,
        title,
        start,
        end,
        color: null,
        status: 'pending' as const,
        visibility: 'private' as const,
        imported: false,
      }
    }

    const NIGHT_EVENTS = [
      timed('sleep-in', 'Sleep', at(4, 23), at(5, 7)),
      timed('sleep-out', 'Sleep', at(5, 23), at(6, 7)),
      timed('feed', 'Night feed', at(5, 2), at(5, 2, 30)),
      timed('film', 'Late film', at(5, 22), at(5, 23, 30)),
      timed('lunch', 'Lunch', at(5, 12), at(5, 13)),
    ]

    function renderDay(): void {
      render(
        <CalendarClient
          view="day"
          date="2026-01-05"
          events={NIGHT_EVENTS}
          wakeHour={WAKE}
          sleepHour={BEDTIME}
          dayWindows={Array.from({ length: 7 }, () => ({ wake: WAKE, sleep: BEDTIME }))}
          use24h
          defaultVisibility="private"
        />,
      )
    }

    function hourRows(): number {
      const column = screen
        .getByTestId('week-calendar')
        .querySelector('div:has(> [data-drag-cell])')!
      return column.querySelectorAll(':scope > [data-drag-cell]').length
    }

    function chip(name: RegExp): HTMLElement | null {
      return within(screen.getByTestId('week-calendar')).queryByRole('button', { name })
    }

    function chips(name: RegExp): HTMLElement[] {
      return within(screen.getByTestId('week-calendar')).queryAllByRole('button', { name })
    }

    it('runs from wake to bedtime while hidden, however early or late the events are', () => {
      renderDay()
      expect(hourRows()).toBe(AWAKE_HOURS)
      expect(chip(/Night feed/)).not.toBeInTheDocument()
      expect(chips(/Sleep/)).toHaveLength(0)
      expect(chip(/Lunch/)).toBeInTheDocument()
      // 22:00–23:30 crosses bedtime: drawn, its cut end square.
      expect(chip(/Late film/)!.closest('.rounded-b-none')).not.toBeNull()
    })

    // ui 0.50.0: a day's events hidden in its sleeping hours sit behind an
    // edge marker above wake and below bedtime, whose popover lists them as
    // the grid's own chips. A night crossing midnight counts on each day it
    // covers: Monday's morning holds Sunday's Sleep and the Night feed.
    it('lists each side of the night behind a marker that opens the hidden chips', async () => {
      const user = userEvent.setup()
      renderDay()
      const grid = within(screen.getByTestId('week-calendar'))
      expect(grid.getAllByRole('button', { name: /while asleep/ })).toHaveLength(2)
      await user.click(
        grid.getByRole('button', { name: '2 while asleep before 07:00 on Monday 5' }),
      )
      const before = await screen.findByRole('dialog', { name: 'Monday 5, before 07:00' })
      expect(within(before).getByRole('button', { name: /Night feed/ })).toBeInTheDocument()
      expect(within(before).getByRole('button', { name: /Sleep/ })).toBeInTheDocument()
      await user.keyboard('{Escape}')
      await user.click(grid.getByRole('button', { name: '1 while asleep after 23:00 on Monday 5' }))
      const after = await screen.findByRole('dialog', { name: 'Monday 5, after 23:00' })
      expect(within(after).getByRole('button', { name: /Sleep/ })).toBeInTheDocument()
    })

    it('shows the whole day and every event once the sleeping hours are shown', async () => {
      const user = userEvent.setup()
      renderDay()
      await user.click(screen.getByRole('switch', { name: 'Show sleeping hours' }))
      expect(hourRows()).toBe(HOURS_PER_DAY)
      expect(chip(/Night feed/)).toBeInTheDocument()
      // Both nights' Sleep: the one ending at wake and the one from bedtime.
      expect(chips(/Sleep/)).toHaveLength(2)
      expect(chip(/Late film/)!.closest('.rounded-b-none')).toBeNull()
    })
  })

  // #762: Today widens today's column about 2x in Week (ui 0.49.0
  // `expandedDate`); Today again restores equal widths.
  describe("Today's wider column", () => {
    const EQUAL = 'minmax(40px, 1fr)'
    const WIDE = 'minmax(40px, 2fr)'

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      // Sat 12 Dec 2026: the rolling week is Fri 11 – Thu 17, today second.
      vi.setSystemTime(new Date(2026, 11, 12, 12))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function columns(): string {
      const header = within(screen.getByTestId('week-calendar'))
        .getByRole('button', { name: 'Sat 12' })
        .closest<HTMLElement>('.grid')!
      return header.style.gridTemplateColumns
    }

    it('widens today from Today and restores equal widths on a second press', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderClient('2026-12-11')
      expect(columns()).not.toContain(WIDE)
      const today = screen.getByRole('button', { name: 'Today' })
      await user.click(today)
      expect(columns()).toBe(`3rem ${EQUAL} ${WIDE} ${Array(5).fill(EQUAL).join(' ')}`)
      expect(today).toHaveAttribute('aria-pressed', 'true')
      await user.click(today)
      expect(columns()).not.toContain(WIDE)
      expect(today).toHaveAttribute('aria-pressed', 'false')
    })

    // #784: the library's own header click (3fr) wins while it holds a
    // column; Today reads not pressed then, and pressed again once it lets go.
    // The navigator hears both through onExpandedDayChange (ui 0.50.0, #791).
    it('reads Today not pressed while a day-header click holds a column', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderClient('2026-12-11')
      const today = screen.getByRole('button', { name: 'Today' })
      await user.click(today)
      const sunday = within(screen.getByTestId('week-calendar')).getByRole('button', {
        name: 'Sun 13',
      })
      await user.click(sunday)
      // ui 0.49.1 (#350) tracks the held column as minmax(0, …) so chips clip.
      expect(columns()).toBe(
        `3rem ${['1fr', '1fr', '3fr', '1fr', '1fr', '1fr', '1fr'].map((t) => `minmax(0, ${t})`).join(' ')}`,
      )
      await waitFor(() => expect(today).toHaveAttribute('aria-pressed', 'false'))
      await user.click(sunday)
      expect(columns()).toBe(`3rem ${EQUAL} ${WIDE} ${Array(5).fill(EQUAL).join(' ')}`)
      await waitFor(() => expect(today).toHaveAttribute('aria-pressed', 'true'))
    })

    // #791: the library reports the hold through onExpandedDayChange, but not
    // its own unmount; Month unmounts the grid, so the navigator drops the
    // hold there and Today in Week afterwards reads pressed again.
    it('reads Today pressed after a held header leaves with the grid for Month', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderClient('2026-12-11')
      await user.click(
        within(screen.getByTestId('week-calendar')).getByRole('button', { name: 'Sun 13' }),
      )
      expect(columns()).toContain('minmax(0, 3fr)')
      await user.keyboard('m')
      expect(screen.queryByTestId('week-calendar')).not.toBeInTheDocument()
      await user.keyboard('w')
      const today = screen.getByRole('button', { name: 'Today' })
      await user.click(today)
      expect(columns()).toBe(`3rem ${EQUAL} ${WIDE} ${Array(5).fill(EQUAL).join(' ')}`)
      expect(today).toHaveAttribute('aria-pressed', 'true')
    })

    // ui 0.49.1 (component-library #355): a new `expandedDate` releases the
    // library's header hold, so Today pressed under a held header widens at once.
    it('releases a held header when Today sets the widening', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderClient('2026-12-11')
      const sunday = within(screen.getByTestId('week-calendar')).getByRole('button', {
        name: 'Sun 13',
      })
      await user.click(sunday)
      expect(columns()).toContain('minmax(0, 3fr)')
      const today = screen.getByRole('button', { name: 'Today' })
      await user.click(today)
      expect(columns()).toBe(`3rem ${EQUAL} ${WIDE} ${Array(5).fill(EQUAL).join(' ')}`)
      expect(sunday).toHaveAttribute('aria-pressed', 'false')
      await waitFor(() => expect(today).toHaveAttribute('aria-pressed', 'true'))
    })
  })

  it('resyncToken re-seeds the calendar from the current events prop after a mutation settles', async () => {
    const user = userEvent.setup()
    renderClient()

    expect(screen.getByRole('button', { name: 'Sun 4' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Morning run/i }))
    await user.click(await screen.findByRole('button', { name: /^Delete$/i }))

    // The real dist applies the chip delete optimistically before the confirm.
    expect(screen.queryByRole('button', { name: /Morning run/i })).not.toBeInTheDocument()

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: /^Delete$/i }))

    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'e1' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())

    // The static events prop re-seeds via the token bump — the chip reappears.
    expect(await screen.findByRole('button', { name: /Morning run/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sun 4' })).toBeInTheDocument()
  })

  // #871, #368: an all-day chip has no popover; a click on it opens the edit
  // dialog, where Save as template works as it does from a timed chip's Edit.
  describe('an all-day chip', () => {
    const holiday = {
      id: 'a1',
      title: 'Holiday',
      start: new Date(2026, 0, 6, 0, 0).toISOString(),
      end: new Date(2026, 0, 6, 23, 59).toISOString(),
      allDay: true,
      color: null,
      status: 'pending' as const,
      visibility: 'private' as const,
      imported: false,
    }
    const saveTemplateMock = vi.fn()

    function renderAllDay(
      allDay: React.ComponentProps<typeof CalendarClient>['events'][number] = holiday,
    ): void {
      render(
        <CalendarClient
          view="week"
          date="2026-01-04"
          events={[...events, allDay]}
          wakeHour={0}
          sleepHour={24}
          dayWindows={DAY_WINDOWS}
          use24h={false}
          defaultVisibility="private"
          myTemplates={[]}
          saveEventAsTemplate={saveTemplateMock}
        />,
      )
    }

    beforeEach(() => {
      saveTemplateMock.mockReset()
      saveTemplateMock.mockResolvedValue({
        data: {
          id: 't1',
          name: 'Holiday',
          title: 'Holiday',
          durationMinutes: 1440,
          allDay: true,
          color: null,
          details: [],
        },
      })
    })

    it('opens the event dialog on a click', async () => {
      const user = userEvent.setup()
      renderAllDay()

      await user.click(screen.getByRole('button', { name: 'Holiday' }))

      const dialog = await screen.findByRole('dialog', { name: 'Edit event' })
      expect(within(dialog).getByLabelText('Title')).toHaveValue('Holiday')
      expect(within(dialog).getByLabelText('All day')).toBeChecked()
    })

    it('saves the event as a template from that dialog', async () => {
      const user = userEvent.setup()
      renderAllDay()

      await user.click(screen.getByRole('button', { name: 'Holiday' }))
      const dialog = await screen.findByRole('dialog', { name: 'Edit event' })
      await user.click(within(dialog).getByRole('button', { name: 'Save as template' }))
      expect(within(dialog).getByLabelText('Template name')).toHaveValue('Holiday')
      await user.click(within(dialog).getByRole('button', { name: 'Save template' }))

      await waitFor(() =>
        expect(saveTemplateMock).toHaveBeenCalledWith({ eventId: 'a1', name: 'Holiday' }),
      )
      expect(await within(dialog).findByTestId('save-template-status')).toHaveTextContent(
        'Saved "Holiday" to My templates',
      )
    })

    it('asks "Edit anyway?" before opening a fixed one, and opens it on yes', async () => {
      const user = userEvent.setup()
      renderAllDay({ ...holiday, fixed: true })

      await user.click(screen.getByRole('button', { name: 'Holiday' }))
      const confirm = await screen.findByRole('alertdialog')
      expect(confirm).toHaveTextContent('Edit "Holiday" anyway?')
      expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument()
      await user.click(within(confirm).getByRole('button', { name: /anyway/i }))

      expect(await screen.findByRole('dialog', { name: 'Edit event' })).toBeInTheDocument()
    })

    it('leaves a fixed one closed when the person cancels', async () => {
      const user = userEvent.setup()
      renderAllDay({ ...holiday, fixed: true })

      await user.click(screen.getByRole('button', { name: 'Holiday' }))
      const confirm = await screen.findByRole('alertdialog')
      await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))

      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument()
    })

    // WCAG 2.4.3: the dialog opens from code, with no Radix Trigger to return
    // focus to, so the app hands it back to the chip that opened it.
    it('returns focus to the chip when the dialog closes on Escape', async () => {
      const user = userEvent.setup()
      renderAllDay()
      const chip = screen.getByRole('button', { name: 'Holiday' })

      chip.focus()
      await user.keyboard('{Enter}')
      await screen.findByRole('dialog', { name: 'Edit event' })
      await user.keyboard('{Escape}')

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument(),
      )
      await waitFor(() => expect(screen.getByRole('button', { name: 'Holiday' })).toHaveFocus())
    })

    it('returns focus to a fixed chip after "Edit anyway" and Escape', async () => {
      const user = userEvent.setup()
      renderAllDay({ ...holiday, fixed: true })
      const chip = screen.getByRole('button', { name: /^Holiday/ })

      chip.focus()
      await user.keyboard('{Enter}')
      const confirm = await screen.findByRole('alertdialog')
      await user.click(within(confirm).getByRole('button', { name: /anyway/i }))
      await screen.findByRole('dialog', { name: 'Edit event' })
      await user.keyboard('{Escape}')

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument(),
      )
      await waitFor(() => expect(screen.getByRole('button', { name: /^Holiday/ })).toHaveFocus())
    })

    it('returns focus to the chip after a save', async () => {
      const user = userEvent.setup()
      renderAllDay()
      const chip = screen.getByRole('button', { name: 'Holiday' })

      chip.focus()
      await user.keyboard('{Enter}')
      const dialog = await screen.findByRole('dialog', { name: 'Edit event' })
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))

      await waitFor(() => expect(updateEventMock).toHaveBeenCalled())
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument(),
      )
      await waitFor(() => expect(screen.getByRole('button', { name: 'Holiday' })).toHaveFocus())
    })

    it('does not send a later edit back to a fixed chip the person declined', async () => {
      const user = userEvent.setup()
      renderAllDay({ ...holiday, fixed: true })

      screen.getByRole('button', { name: /^Holiday/ }).focus()
      await user.keyboard('{Enter}')
      const confirm = await screen.findByRole('alertdialog')
      await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /Morning run/i }))
      // The popover's Edit opens its inline editor; its Save fires onEventEdit.
      await user.click(await screen.findByRole('button', { name: /^Edit$/i }))
      await user.click(await screen.findByRole('button', { name: 'Save' }))
      await screen.findByRole('dialog', { name: 'Edit event' })
      await user.keyboard('{Escape}')

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument(),
      )
      expect(screen.getByRole('button', { name: /^Holiday/ })).not.toHaveFocus()
    })

    it('leaves a timed chip opening its popover, not the dialog', async () => {
      const user = userEvent.setup()
      renderAllDay()

      await user.click(screen.getByRole('button', { name: /Morning run/i }))

      expect(await screen.findByRole('button', { name: /^Edit$/i })).toBeInTheDocument()
      expect(screen.queryByRole('dialog', { name: 'Edit event' })).not.toBeInTheDocument()
    })
  })
})
