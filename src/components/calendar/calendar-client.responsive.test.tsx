import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CalendarClient } from './calendar-client'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))
vi.mock('@/server/actions/event-bulk', () => ({ moveEvents: vi.fn() }))
vi.mock('@/components/calendar/selection-toolbar', () => ({ SelectionToolbar: () => null }))
vi.mock('@/components/forms/event-form-dialog', () => ({ EventFormDialog: () => null }))
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({ dayCount }: { dayCount?: number }) => (
    <div data-testid="week-calendar-view" data-day-count={String(dayCount)} />
  ),
}))
vi.mock('@/components/calendar/calendar-navigator', () => ({
  CalendarNavigator: ({ children }: { children: (nav: unknown) => React.ReactNode }) => (
    <div data-testid="navigator">
      {children({
        view: 'week',
        anchor: new Date(2026, 0, 4),
        picked: null,
        goTo: vi.fn(),
        openDay: vi.fn(),
      })}
    </div>
  ),
}))
vi.mock('@/lib/ui', () => ({
  Skeleton: ({ className }: { className?: string }) => <div className={className} />,
  SleepToggle: () => <button type="button">sleep-toggle</button>,
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  toast: { error: vi.fn() },
  AlertDialog: () => null,
  AlertDialogContent: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}))

function calendar(): React.JSX.Element {
  return (
    <CalendarClient
      date="2026-01-04"
      events={[]}
      wakeHour={8}
      sleepHour={22}
      dayWindows={Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))}
      use24h={false}
      defaultVisibility="private"
    />
  )
}

function renderCalendar(): void {
  render(calendar())
}

describe('CalendarClient at phone width', () => {
  it('keeps the actions on one row: the sleep toggle beside the Add menu', () => {
    renderCalendar()

    const actions = screen.getByRole('button', { name: 'Add' }).parentElement as HTMLElement
    expect(actions).toContainElement(screen.getByRole('button', { name: 'sleep-toggle' }))
    expect(actions).not.toHaveClass('flex-wrap')
  })

  it('squeezes the week below md instead of scrolling it sideways', () => {
    renderCalendar()

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-day-count', '7')
    // The scroller and 640px floor apply from md only.
    expect(view.closest('.md\\:overflow-x-auto')).not.toBeNull()
    expect(view.closest('.md\\:min-w-\\[640px\\]')).not.toBeNull()
    expect(view.closest('.overflow-x-auto')).toBeNull()
    expect(view.closest('.min-w-\\[640px\\]')).toBeNull()
  })

  it('server-renders a header placeholder and a nav-less grid skeleton, no navigator', () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(calendar())
    expect(holder.querySelector('[data-testid="navigator"]')).toBeNull()
    const header = holder.querySelector('[data-testid="calendar-header-skeleton"]')
    expect(header).toHaveClass('mb-4', 'h-11')
    // Phones draw one 44px row (cybond-specs#18); only from md does a header
    // under 600px take the switcher's second row.
    expect(header).toHaveClass('md:@max-[600px]:h-[100px]')
    expect(header).not.toHaveClass('@max-[600px]:h-[100px]')
    const [title, switcher] = Array.from(header?.children ?? [])
    expect(title).toHaveClass('h-11', 'max-md:w-full')
    expect(switcher).toHaveClass('max-md:hidden')
    expect(header?.nextElementSibling).toHaveAttribute('data-testid', 'week-calendar-skeleton')
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')).toBeNull()
  })
})
