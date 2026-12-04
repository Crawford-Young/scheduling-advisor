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
  ClientWeekCalendar: () => <div data-testid="week-calendar-view" />,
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
  it('lets the toolbar wrap (New habit / New event / sleep toggle)', () => {
    renderCalendar()

    const toolbar = screen.getByRole('button', { name: 'New event' }).parentElement
      ?.parentElement as HTMLElement
    expect(toolbar).toContainElement(screen.getByRole('button', { name: 'sleep-toggle' }))
    expect(toolbar).toHaveClass('flex-wrap')
  })

  it('wraps the week view in an overflow-x-auto scroller with a min-w guard inside it', () => {
    renderCalendar()

    const view = screen.getByTestId('week-calendar-view')
    const scroller = view.closest('.overflow-x-auto')
    expect(scroller).not.toBeNull()
    const guard = view.closest('[class*="min-w-"]')
    expect(guard).not.toBeNull()
    expect(scroller?.contains(guard)).toBe(true)
  })
})
