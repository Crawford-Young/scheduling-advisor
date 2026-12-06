import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from './client-week-calendar'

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

  it('renders the three-day phone view over the real library when asked', async () => {
    const user = userEvent.setup()
    const onWeekChange = vi.fn()
    render(
      <ClientWeekCalendar
        threeDayOnPhones
        defaultWeekStart="2026-05-31"
        events={[EVENT]}
        onWeekChange={onWeekChange}
      />,
    )
    const days = screen.getByRole('navigation', { name: 'Days' })
    expect(screen.getByText('May 31 – Jun 2')).toBeInTheDocument()

    // Sun → Wed → Thu (the last full window) → the next week, through the
    // library's own (CSS-hidden) Next week button.
    for (let i = 0; i < 3; i += 1) {
      await user.click(within(days).getByRole('button', { name: 'Next 3 days' }))
    }

    expect(onWeekChange).toHaveBeenCalledExactlyOnceWith('2026-06-07')
    expect(screen.getByText('Jun 7 – 9')).toBeInTheDocument()
    expect(screen.queryByText('Standup')).not.toBeInTheDocument()
  })

  it('keeps the seven-day view with no Days nav by default', () => {
    render(<ClientWeekCalendar defaultWeekStart="2026-05-31" events={[EVENT]} />)

    expect(screen.queryByRole('navigation', { name: 'Days' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Week calendar' }).parentElement).not.toHaveAttribute(
      'data-day-range-start',
    )
  })

  // As in ThreeDayWeekView, the phone Days nav sits above the bordered
  // calendar, in place of the library's nav row inside it.
  it('puts a phone Days nav row above the bordered skeleton for the three-day view', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(<ClientWeekCalendar threeDayOnPhones events={[]} />)
    const card = holder.querySelector('[data-testid="week-calendar-skeleton"]')
    const daysNav = holder.querySelector('[data-testid="week-calendar-skeleton-days-nav"]')

    expect(daysNav).toHaveClass('h-[60px]', 'md:hidden')
    expect(daysNav?.nextElementSibling).toBe(card)
    expect(card).toHaveClass('border')
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')).toHaveClass(
      'h-[45px]',
      'max-md:hidden',
    )
  })

  it("keeps only the library's nav row in the seven-day skeleton", () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(<ClientWeekCalendar events={[]} />)
    const nav = holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')

    expect(nav).toHaveClass('h-[45px]')
    expect(nav).not.toHaveClass('max-md:hidden')
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-days-nav"]')).toBeNull()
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
