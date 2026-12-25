import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AsleepRowsByWidth } from '@/lib/calendar-asleep-rows'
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
  CalendarNavigator: ({
    addMenu,
    children,
  }: {
    addMenu: React.ReactNode
    children: (nav: unknown) => React.ReactNode
  }) => (
    <div data-testid="navigator">
      {addMenu}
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
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}))

function calendar(
  asleepRows?: AsleepRowsByWidth,
  events: React.ComponentProps<typeof CalendarClient>['events'] = [],
): React.JSX.Element {
  return (
    <CalendarClient
      date="2026-01-04"
      events={events}
      wakeHour={8}
      sleepHour={22}
      dayWindows={Array.from({ length: 7 }, () => ({ wake: 8, sleep: 22 }))}
      use24h={false}
      defaultVisibility="private"
      asleepRows={asleepRows}
    />
  )
}

function renderCalendar(): void {
  render(calendar())
}

describe('CalendarClient at phone width', () => {
  // #803: every control sits in the navigator's one header row, so with an
  // empty calendar the only row above it is the cue.
  it('keeps Add in the header row and above it only the empty cue', () => {
    renderCalendar()

    const navigator = screen.getByTestId('navigator')
    expect(navigator).toContainElement(screen.getByRole('button', { name: 'Add' }))
    expect(screen.queryByRole('button', { name: 'sleep-toggle' })).not.toBeInTheDocument()
    const cueRow = screen.getByTestId('calendar-empty-cue').parentElement as HTMLElement
    expect(cueRow.nextElementSibling).toBe(navigator)
    expect(cueRow.children).toHaveLength(1)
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
    // One 44px row at every width (#803): the header never takes a second row.
    expect(header?.className).not.toMatch(/h-\[100px\]/)
    expect(header).not.toHaveClass('flex-wrap')
    const [title, controls] = Array.from(header?.children ?? [])
    expect(title).toHaveClass('h-11', 'max-md:w-full')
    expect(controls).toHaveClass('h-11', 'max-md:hidden')
    expect(header?.nextElementSibling).toHaveAttribute('data-testid', 'week-calendar-skeleton')
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-nav"]')).toBeNull()
  })

  // #819: the page works the rows out; the skeleton draws them.
  it('server-renders the asleep rows the page names', () => {
    const rows = { before: true, after: false }
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(calendar({ phone: rows, desktop: rows }))
    const drawn = [...holder.querySelectorAll('[data-asleep-row]')]
    expect(drawn.map((row) => row.getAttribute('data-asleep-row'))).toEqual(['before'])
  })

  // The loaded week's all-day chips open their event, so on touch they are 44 px.
  it("server-renders the all-day row at the loaded week's touch height", () => {
    const holder = document.createElement('div')
    holder.innerHTML = renderToString(
      calendar(undefined, [
        {
          id: 'evt-1',
          title: 'Day trip',
          start: '2026-01-06T00:00:00',
          end: '2026-01-07T00:00:00',
          allDay: true,
          status: 'pending',
          visibility: 'private',
          imported: false,
        },
      ]),
    )
    expect(holder.querySelector('[data-testid="week-calendar-skeleton-all-day"]')).toHaveClass(
      'h-[24px]',
      '[@media(pointer:coarse)]:h-[51px]',
    )
  })
})
