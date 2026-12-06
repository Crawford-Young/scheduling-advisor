import * as React from 'react'
import { render, screen } from '@testing-library/react'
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
vi.mock('@/components/forms/event-form-dialog', () => ({ EventFormDialog: () => null }))
vi.mock('@/components/calendar/client-week-calendar', () => ({
  ClientWeekCalendar: ({ threeDayOnPhones }: { threeDayOnPhones?: boolean }) => (
    <div data-testid="week-calendar-view" data-three-day={String(threeDayOnPhones)} />
  ),
}))
vi.mock('@/lib/ui', () => ({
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

function renderCalendar(): void {
  render(
    <CalendarClient
      weekStart="2026-01-04"
      events={[]}
      wakeHour={8}
      sleepHour={22}
      dayWindows={Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))}
      use24h={false}
      defaultVisibility="private"
    />,
  )
}

describe('CalendarClient at phone width', () => {
  it('keeps the actions on one row: the sleep toggle beside the Add menu', () => {
    renderCalendar()

    const actions = screen.getByRole('button', { name: 'Add' }).parentElement as HTMLElement
    expect(actions).toContainElement(screen.getByRole('button', { name: 'sleep-toggle' }))
    expect(actions).not.toHaveClass('flex-wrap')
  })

  it('shows three days at a time on phones instead of a sideways scroller', () => {
    renderCalendar()

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-three-day', 'true')
    // The scroller and 640px floor apply from md only: the phone shows 3 days.
    expect(view.closest('.md\\:overflow-x-auto')).not.toBeNull()
    expect(view.closest('.md\\:min-w-\\[640px\\]')).not.toBeNull()
    expect(view.closest('.overflow-x-auto')).toBeNull()
    expect(view.closest('.min-w-\\[640px\\]')).toBeNull()
  })
})
