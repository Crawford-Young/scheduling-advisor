'use client'

import * as React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button, WeekCalendarView, type WeekCalendarViewProps } from '@/lib/ui'
import {
  initialWindowStart,
  shownWeekSunday,
  stepWindow,
  windowLabel,
  WINDOW_DAYS,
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
const DRAG_POINTER_EVENTS = ['pointermove', 'pointerup'] as const
// The library hit-tests a day column as left <= x < right.
const LAST_PIXEL_INSET = 1

/**
 * The library maps a drag pointer that is over no day column (the hour gutter,
 * or past the last column) to Sunday, which a phone window may hide. Before
 * its grid handlers read the pointer, clamp x to the shown day columns (the
 * ones with a box), so a stray drag lands on the nearest shown day.
 */
function clampDragPointer(event: PointerEvent): void {
  // A capture listener on the wrapper only sees targets inside it: elements.
  const grid = (event.target as Element).closest('[role="region"] > .grid')
  if (grid === null) return
  const shown = Array.from(grid.children)
    .slice(1)
    .map((column) => column.getBoundingClientRect())
    .filter((box) => box.width > 0)
  if (shown.length === 0) return
  const x = Math.min(
    Math.max(event.clientX, shown[0]!.left),
    shown[shown.length - 1]!.right - LAST_PIXEL_INSET,
  )
  // clientX is a read-only getter; an own property shadows it for this event.
  if (x !== event.clientX) Object.defineProperty(event, 'clientX', { value: x })
}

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

  React.useEffect(() => {
    const wrapper = wrapperRef.current!
    for (const type of DRAG_POINTER_EVENTS) {
      wrapper.addEventListener(type, clampDragPointer, { capture: true })
    }
    return () => {
      for (const type of DRAG_POINTER_EVENTS) {
        wrapper.removeEventListener(type, clampDragPointer, { capture: true })
      }
    }
  }, [])

  const now = new Date()
  const todaySunday = shownWeekSunday(undefined, now)
  const todayIndex = now.getDay()
  const showsToday =
    weekSunday === todaySunday && todayIndex >= start && todayIndex < start + WINDOW_DAYS

  function clickLibrary(label: LibraryNavLabel, nextStart: number): void {
    pendingStartRef.current = nextStart
    // The library's nav bar is the region's first child. Previous and Next
    // carry aria-labels; Today (0.43.0) has only its text, so match either.
    // Only clicks call this, so the wrapper is mounted.
    const buttons = wrapperRef.current!.querySelectorAll<HTMLButtonElement>(
      ':scope > [role="region"] > div:first-child button',
    )
    Array.from(buttons)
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
    if (showsToday) return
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
          className="h-11 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          // aria-disabled, not disabled: a natively disabled button drops the
          // focus of the press that just landed on today's window.
          aria-disabled={showsToday}
          onClick={goToToday}
        >
          Today
        </Button>
      </nav>
      <WeekCalendarView {...props} onWeekChange={handleWeekChange} />
    </div>
  )
}
