'use client'

import * as React from 'react'
import { flushSync } from 'react-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button, DatePicker, WeekCalendarView, type WeekCalendarViewProps } from '@/lib/ui'
import {
  initialWindowStart,
  shownWeekSunday,
  stepWindow,
  windowFirstDay,
  windowForDate,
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
// unchanged) and its onWeekChange still drives `?week=`. The range label is
// also the trigger of the library's DatePicker; a date in another week is
// reached through the hidden bar's Year, Month and Day selects. Delete once the
// library ships a day count.

type LibraryNavLabel = 'Previous week' | 'Next week' | 'Today'

const NAV_BUTTON_CLASS = 'h-11 w-11 shrink-0'
// The library nav bar's date selects, set year first: each change keeps the
// other parts (clamping the day), so the Day select, set last, lands exactly.
const LIBRARY_DATE_SELECTS: readonly {
  readonly label: 'Year' | 'Month' | 'Day'
  readonly value: (date: Date) => number
}[] = [
  { label: 'Year', value: (date) => date.getFullYear() },
  { label: 'Month', value: (date) => date.getMonth() },
  { label: 'Day', value: (date) => date.getDate() },
]
// The library's Year select offers ten years either side of the year its
// module loaded in; this module loads with it, so a tab left open across New
// Year still offers only years that select has.
const LIBRARY_YEAR_SPAN = 10
const LIBRARY_BASE_YEAR = new Date().getFullYear()
// The library's Calendar fades outside days to 25% opacity, under AA
// contrast; the muted token replaces it (Crawford-Young/component-library),
// except on the selected day, whose accent fill needs its own text colour.
const PICKER_CLASS_NAMES = {
  outside: 'text-muted-foreground aria-selected:text-accent-foreground',
} as const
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
  // Non-null while a picked date drives the library's selects: collects the
  // week the library lands on, so only the final week reaches onWeekChange.
  const jumpRef = React.useRef<{ week: string } | null>(null)
  const pickerHintId = React.useId()
  const pickerLabelId = React.useId()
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

  // The library's nav bar is the region's first child. Only clicks reach
  // here, so the wrapper is mounted.
  function libraryNavBar(): Element {
    return wrapperRef.current!.querySelector(':scope > [role="region"] > div:first-child')!
  }

  function clickLibrary(label: LibraryNavLabel, nextStart: number): void {
    pendingStartRef.current = nextStart
    // Previous and Next carry aria-labels; Today (0.43.0) has only its text,
    // so match either.
    const buttons = libraryNavBar().querySelectorAll<HTMLButtonElement>('button')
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

  function pickDate(date: Date | undefined): void {
    // Picking the selected day again clears the picker's value: nothing to do.
    if (date === undefined) return
    const target = windowForDate(date)
    if (target.sunday === weekSunday) {
      setStart(target.start)
      return
    }
    const jump = { week: weekSunday }
    jumpRef.current = jump
    try {
      for (const { label, value } of LIBRARY_DATE_SELECTS) {
        const select = libraryNavBar().querySelector<HTMLSelectElement>(
          `select[aria-label="${label}"]`,
        )!
        select.value = String(value(date))
        // Each change must render before the next reads the library's date.
        flushSync(() => select.dispatchEvent(new Event('change', { bubbles: true })))
      }
      // A select change expands the picked day; collapse it to keep three days.
      wrapperRef
        .current!.querySelector<HTMLButtonElement>(
          ':scope > [role="region"] > .grid > button[aria-pressed="true"]',
        )!
        .click()
    } finally {
      // Never leave later library week changes swallowed.
      jumpRef.current = null
    }
    const { week } = jump
    setWeekSunday(week)
    setStart(target.start)
    onWeekChange?.(week)
  }

  function handleWeekChange(week: string): void {
    if (jumpRef.current !== null) {
      jumpRef.current.week = week
      return
    }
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
        <div className="flex flex-1 justify-center">
          <DatePicker
            value={windowFirstDay(weekSunday, start)}
            onValueChange={pickDate}
            fromYear={LIBRARY_BASE_YEAR - LIBRARY_YEAR_SPAN}
            toYear={LIBRARY_BASE_YEAR + LIBRARY_YEAR_SPAN}
            calendarClassNames={PICKER_CLASS_NAMES}
            renderTrigger={() => (
              <Button
                type="button"
                variant="ghost"
                className="h-11 min-w-11 px-3 text-sm font-medium"
                aria-labelledby={`${pickerHintId} ${pickerLabelId}`}
              >
                <span id={pickerHintId} className="sr-only">
                  Choose date
                </span>
                <span id={pickerLabelId} aria-live="polite">
                  {windowLabel(weekSunday, start)}
                </span>
              </Button>
            )}
          />
        </div>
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
