import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from './client-week-calendar'
import { WeekCalendarSkeleton } from './week-calendar-skeleton'

const HOUR_HEIGHT_PX = 56

// Tuesday 2 June 2026, 10:00–11:00 LOCAL — built with the local constructor so
// the test holds in any zone the suite runs in.
const EVENT: CalendarEvent = {
  id: 'evt-1',
  title: 'Standup',
  start: new Date(2026, 5, 2, 10, 0).toISOString(),
  end: new Date(2026, 5, 2, 11, 0).toISOString(),
  color: 'default',
}

const TIME_TEXT = /\d{1,2}:\d{2}/

function gridHeight(html: string): string | undefined {
  const holder = document.createElement('div')
  holder.innerHTML = html
  const grid = holder.querySelector<HTMLElement>('[data-testid="week-calendar-skeleton-grid"]')
  return grid?.style.height
}

describe('ClientWeekCalendar', () => {
  it('server-renders a skeleton with no zone-dependent content', () => {
    const html = renderToString(
      <ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} />,
    )

    expect(html).toContain('data-testid="week-calendar-skeleton"')
    expect(html).not.toContain('Standup')
    expect(html).not.toMatch(TIME_TEXT)
    expect(html).not.toContain('Week calendar')
  })

  it('renders the real calendar, at the seeded week, once in the browser', () => {
    render(<ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} />)

    expect(screen.getByRole('region', { name: 'Week calendar' })).toBeInTheDocument()
    expect(screen.getByText('Standup')).toBeInTheDocument()
    expect(screen.queryByTestId('week-calendar-skeleton')).not.toBeInTheDocument()
  })

  it('hydrates the server skeleton into the calendar without a recoverable error', async () => {
    const element = <ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} />
    const container = document.createElement('div')
    container.innerHTML = renderToString(element)
    document.body.appendChild(container)
    const errors: unknown[] = []

    const root = await act(async () =>
      hydrateRoot(container, element, { onRecoverableError: (error) => errors.push(error) }),
    )

    expect(errors).toEqual([])
    expect(container.querySelector('[aria-label="Week calendar"]')).not.toBeNull()
    expect(container.textContent).toContain('Standup')
    act(() => root.unmount())
    container.remove()
  })

  it('keeps the calendar mounted across prop changes, so in-calendar navigation survives a resync', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} resyncToken={0} />,
    )

    await user.click(screen.getByRole('button', { name: 'Next week' }))
    expect(screen.queryByText('Standup')).not.toBeInTheDocument()

    rerender(<ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} resyncToken={1} />)

    // A remount would re-seed from defaultWeekStart and show Standup again.
    expect(screen.queryByText('Standup')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Previous week' }))
    expect(screen.getByText('Standup')).toBeInTheDocument()
  })

  it('draws a controlled day count at the given date, reporting navigation through onDateChange', async () => {
    const user = userEvent.setup()
    const onDateChange = vi.fn()
    render(
      <ClientWeekCalendar
        dayCount={3}
        date={new Date(2026, 5, 1)}
        events={[EVENT]}
        onDateChange={onDateChange}
      />,
    )

    expect(screen.getByRole('region', { name: '3-day calendar' })).toBeInTheDocument()
    expect(screen.getByText('Standup')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /next/i }))
    expect(onDateChange).toHaveBeenCalledWith(new Date(2026, 5, 4), 'next')
    // Controlled: the range waits for the app to move `date`.
    expect(screen.getByText('Standup')).toBeInTheDocument()
  })

  it('drops the library nav bar when hideNav is set', () => {
    render(<ClientWeekCalendar hideNav date={new Date(2026, 5, 1)} events={[EVENT]} />)

    expect(screen.queryByRole('button', { name: 'Next week' })).not.toBeInTheDocument()
    expect(screen.getByText('Standup')).toBeInTheDocument()
  })

  it("keeps the library's nav row in the skeleton by default", () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(<ClientWeekCalendar events={[]} />)

    expect(holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')).toHaveClass(
      'h-[45px]',
    )
  })

  // The app's own header (CalendarNavigator) drives the range, so the
  // library's nav row is neither drawn nor reserved.
  it('drops the nav row from the skeleton when hideNav is set', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(<ClientWeekCalendar hideNav events={[]} />)

    expect(holder.querySelector('[data-testid="week-calendar-skeleton"]')).toHaveClass('border')
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')).toBeNull()
  })

  it('sizes the skeleton grid to the library default of 14 hours', () => {
    const html = renderToString(<ClientWeekCalendar events={[]} />)
    expect(gridHeight(html)).toBe(`${14 * HOUR_HEIGHT_PX}px`)
  })

  it('sizes the skeleton grid to hourCount when no day windows apply', () => {
    const html = renderToString(<ClientWeekCalendar events={[]} hourStart={9} hourCount={8} />)
    expect(gridHeight(html)).toBe(`${8 * HOUR_HEIGHT_PX}px`)
  })

  it('sizes the skeleton grid to the full day when sleep zones are on', () => {
    const html = renderToString(
      <ClientWeekCalendar events={[]} hourCount={8} sleepEnabled dayWindows={[]} />,
    )
    expect(gridHeight(html)).toBe(`${24 * HOUR_HEIGHT_PX}px`)
  })

  it('sizes the skeleton grid to the union of seven day windows, rounded outward', () => {
    const windows = [
      { wake: 7.5, sleep: 22 },
      ...Array.from({ length: 6 }, () => ({ wake: 9, sleep: 17.25 })),
    ]
    const html = renderToString(
      <ClientWeekCalendar events={[]} hourCount={8} dayWindows={windows} />,
    )
    // floor(7.5) = 7 to ceil(22) = 22 → 15 hours.
    expect(gridHeight(html)).toBe(`${15 * HOUR_HEIGHT_PX}px`)
  })

  it('ignores a day-window list that is not seven long, as the library does', () => {
    const html = renderToString(
      <ClientWeekCalendar events={[]} hourCount={8} dayWindows={[{ wake: 0, sleep: 24 }]} />,
    )
    expect(gridHeight(html)).toBe(`${8 * HOUR_HEIGHT_PX}px`)
  })

  it('adds the all-day row when any event is all-day, as the library does', () => {
    const allDay: CalendarEvent = { ...EVENT, id: 'evt-2', allDay: true }
    const withRow = renderToString(<ClientWeekCalendar events={[EVENT, allDay]} />)
    const withoutRow = renderToString(<ClientWeekCalendar events={[EVENT]} />)

    expect(withRow).toContain('data-testid="week-calendar-skeleton-all-day"')
    expect(withoutRow).not.toContain('data-testid="week-calendar-skeleton-all-day"')
  })

  // The library makes an all-day chip 44 px tall on touch only when it opens.
  it.each([
    { name: 'taller on touch when its events open', onEventClick: vi.fn(), tall: true },
    { name: 'the same on touch when they do not', onEventClick: undefined, tall: false },
  ])("gives the all-day row the library's own height, $name", ({ onEventClick, tall }) => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(
      <ClientWeekCalendar events={[{ ...EVENT, allDay: true }]} onEventClick={onEventClick} />,
    )
    const row = holder.querySelector('[data-testid="week-calendar-skeleton-all-day"]')
    expect(row).toHaveClass('h-[24px]')
    expect(row?.classList.contains('[@media(pointer:coarse)]:h-[51px]')).toBe(tall)
  })

  // The library adds a row over and under the grid when the shown days hold
  // events outside the awake hours (#819).
  it('reserves the asleep rows only at the widths that will draw them', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(
      <WeekCalendarSkeleton
        events={[]}
        asleepRows={{
          phone: { before: false, after: true },
          desktop: { before: true, after: true },
        }}
      />,
    )
    const [before, after, ...rest] = holder.querySelectorAll('[data-asleep-row]')

    expect(rest).toHaveLength(0)
    expect(before).toHaveAttribute('data-asleep-row', 'before')
    expect(before).toHaveClass('max-md:hidden', 'border-b')
    expect(before?.nextElementSibling).toHaveAttribute('data-testid', 'week-calendar-skeleton-grid')
    expect(after).toHaveAttribute('data-asleep-row', 'after')
    expect(after).not.toHaveClass('max-md:hidden')
    expect(after).not.toHaveClass('md:hidden')
    expect(after).not.toHaveClass('border-b')
    expect(after?.previousElementSibling).toHaveAttribute(
      'data-testid',
      'week-calendar-skeleton-grid',
    )
  })

  it('hides an asleep row from md when only a phone draws it', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(
      <WeekCalendarSkeleton
        events={[]}
        asleepRows={{
          phone: { before: true, after: false },
          desktop: { before: false, after: false },
        }}
      />,
    )
    const rows = holder.querySelectorAll('[data-asleep-row]')

    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveClass('md:hidden')
  })

  it('reserves no asleep row when the caller names none', () => {
    const html = renderToString(<ClientWeekCalendar events={[EVENT]} />)
    expect(html).not.toContain('data-asleep-row')
  })

  it('passes className through and scrolls like the library root', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(<ClientWeekCalendar events={[]} className="h-full" />)
    const root = holder.querySelector('[data-testid="week-calendar-skeleton"]')

    expect(root).toHaveClass('h-full', 'overflow-auto')
    expect(root).not.toHaveClass('overflow-hidden')
  })

  it('honours a custom hourHeight', () => {
    const html = renderToString(<ClientWeekCalendar events={[]} hourCount={2} hourHeight={40} />)
    expect(gridHeight(html)).toBe('80px')
  })
})
