'use client'

import * as React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button, WeekCalendarView, type WeekCalendarViewProps } from '@/lib/ui'
import {
  initialWindowStart,
  shownWeekSunday,
  stepWindow,
  windowLabel,
  type WindowDirection,
} from '@/lib/three-day-window'

// App-side shim for the library's missing day-count prop on WeekCalendarView
// (Crawford-Young/component-library "week calendar day count"). Phones see a
// three-day window of the library's week: the library still renders all seven
// days, once, and globals.css hides the other four columns below `md` by the
// wrapper's `data-day-range-start` (and hides the library's own week nav bar,
// which this phone-only Days nav replaces). Crossing a week clicks that hidden
// library button, so the library is never remounted (resyncToken semantics
// unchanged) and its onWeekChange still drives `?week=`. Delete once the
// library ships a day count.

type LibraryNavLabel = 'Previous week' | 'Next week' | 'Today'

const NAV_BUTTON_CLASS = 'h-11 w-11 shrink-0'
const VISIBLE_DAYS = 3

export function ThreeDayWeekView(props: WeekCalendarViewProps): React.JSX.Element {
  const { defaultWeekStart, onWeekChange } = props
  const wrapperRef = React.useRef<HTMLDivElement>(null)
  // Set just before clicking a library nav button; the week change it fires
  // lands on this window instead of the week's default one.
  const pendingStartRef = React.useRef<number | null>(null)
  // Mounted on the client only (ClientWeekCalendar), so `new Date()` is the
  // viewer's own day.
  const [weekSunday, setWeekSunday] = React.useState(() =>
    shownWeekSunday(defaultWeekStart, new Date()),
  )
  const [start, setStart] = React.useState(() => initialWindowStart(defaultWeekStart, new Date()))

  const now = new Date()
  const todaySunday = shownWeekSunday(undefined, now)
  const todayIndex = now.getDay()
  const showsToday =
    weekSunday === todaySunday && todayIndex >= start && todayIndex < start + VISIBLE_DAYS

  function clickLibrary(label: LibraryNavLabel, nextStart: number): void {
    pendingStartRef.current = nextStart
    // The library's nav bar is the region's first child. Previous and Next
    // carry aria-labels; Today (0.43.0) has only its text, so match either.
    const buttons = wrapperRef.current?.querySelectorAll<HTMLButtonElement>(
      ':scope > [role="region"] > div:first-child button',
    )
    Array.from(buttons ?? [])
      .find(
        (button) =>
          button.getAttribute('aria-label') === label || button.textContent?.trim() === label,
      )
      ?.click()
  }

  function step(direction: WindowDirection): void {
    const next = stepWindow(start, direction)
    if (next.weekDelta === 0) setStart(next.start)
    else clickLibrary(next.weekDelta === 1 ? 'Next week' : 'Previous week', next.start)
  }

  function goToToday(): void {
    const todayStart = initialWindowStart(undefined, new Date())
    if (weekSunday === todaySunday) setStart(todayStart)
    else clickLibrary('Today', todayStart)
  }

  function handleWeekChange(week: string): void {
    setWeekSunday(week)
    // The library's own (desktop) nav resets the window for the new week.
    setStart(pendingStartRef.current ?? initialWindowStart(week, new Date()))
    pendingStartRef.current = null
    onWeekChange?.(week)
  }

  return (
    <div ref={wrapperRef} data-day-range-start={start}>
      <nav
        aria-label="Days"
        className="bg-background sticky top-0 z-30 flex items-center gap-2 py-2 md:hidden"
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={NAV_BUTTON_CLASS}
          aria-label="Previous 3 days"
          onClick={() => step(-1)}
        >
          <ChevronLeft className="size-5" aria-hidden="true" />
        </Button>
        <p aria-live="polite" className="flex-1 text-center text-sm font-medium">
          {windowLabel(weekSunday, start)}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={NAV_BUTTON_CLASS}
          aria-label="Next 3 days"
          onClick={() => step(1)}
        >
          <ChevronRight className="size-5" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 shrink-0"
          disabled={showsToday}
          onClick={goToToday}
        >
          Today
        </Button>
      </nav>
      <WeekCalendarView {...props} onWeekChange={handleWeekChange} />
    </div>
  )
}
