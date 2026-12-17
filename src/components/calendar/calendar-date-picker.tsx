'use client'
import * as React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type MiniMonthRange,
} from '@/lib/ui'
import { cn } from '@/lib/utils'

const DAYS_PER_WEEK = 7
const WEEKS_SHOWN = 6
const GRID_DAYS = DAYS_PER_WEEK * WEEKS_SHOWN
const MONTHS_PER_YEAR = 12
/** The year select lists this many years either side of today (always plus the shown year). */
const YEAR_SPAN = 10
const ARROW_STEP: Readonly<Record<string, number>> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -DAYS_PER_WEEK,
  ArrowDown: DAYS_PER_WEEK,
}

const dayNameFormat = new Intl.DateTimeFormat('en-US', {
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
})
const monthNameFormat = new Intl.DateTimeFormat('en-US', { month: 'long' })
const weekdayLong = new Intl.DateTimeFormat('en-US', { weekday: 'long' })
const weekdayNarrow = new Intl.DateTimeFormat('en-US', { weekday: 'narrow' })
/** Any year works to name a month; 2000 is just a fixed one. */
const NAME_REFERENCE_YEAR = 2000
const MONTH_NAMES: readonly string[] = Array.from({ length: MONTHS_PER_YEAR }, (_, month) =>
  monthNameFormat.format(new Date(NAME_REFERENCE_YEAR, month, 1)),
)
const monthYearFormat = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' })

/**
 * The library's FOCUS_BANDS (`@crawfordyoung/ui`, `src/lib/focus.ts`, not
 * exported): a transparent outline that forced-colors mode repaints, plus inset
 * bands inside the control (`shadow-focus-bands`, tailwind.config.ts), so focus
 * stays visible in High Contrast and a neighbouring cell never paints over it.
 */
const FOCUS_RING =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-transparent focus-visible:-outline-offset-2 focus-visible:shadow-focus-bands'
const STEP_BUTTON = `inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-muted ${FOCUS_RING}`

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function monthStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function addDays(date: Date, count: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + count)
}

/**
 * The years the year select offers: ten either side of the current year, plus
 * `shownYear` (the displayed month's) as ONE extra option when it lies outside
 * that window, so the select always holds the value it shows yet a far
 * `?date=` can never make the list long.
 */
export function yearOptions(currentYear: number, shownYear: number): readonly number[] {
  const first = currentYear - YEAR_SPAN
  const last = currentYear + YEAR_SPAN
  const window = Array.from({ length: last - first + 1 }, (_, i) => first + i)
  if (shownYear < first) return [shownYear, ...window]
  if (shownYear > last) return [...window, shownYear]
  return window
}

/** The day `count` months from `date`, the day-of-month clamped to the target month's length. */
function addMonths(date: Date, count: number): Date {
  const target = new Date(date.getFullYear(), date.getMonth() + count, 1)
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  return new Date(target.getFullYear(), target.getMonth(), Math.min(date.getDate(), lastDay))
}

/** Where a navigation key moves focus from `day`, or null for a key the grid ignores. */
function keyTarget(key: string, day: Date): Date | null {
  const step = ARROW_STEP[key]
  if (step !== undefined) return addDays(day, step)
  if (key === 'Home') return addDays(day, -day.getDay())
  if (key === 'End') return addDays(day, DAYS_PER_WEEK - 1 - day.getDay())
  if (key === 'PageUp') return addMonths(day, -1)
  if (key === 'PageDown') return addMonths(day, 1)
  return null
}

interface CalendarDatePickerProps {
  /** The shown day, selected in the grid. */
  readonly value: Date
  readonly onValueChange: (day: Date) => void
  /** Days inside get the range tint (the visible range). */
  readonly highlightRange?: MiniMonthRange
  /** Days with an event get a dot. */
  readonly markedDates?: readonly Date[]
}

/**
 * The header's month calendar (cybond-specs#47): the library `MiniMonth`'s
 * grid, names and attributes with 44 px controls, plus month and year selects
 * between the month arrows so a far date is two picks, not many arrow presses.
 * A select or arrow only changes the month DISPLAYED; only a day pick reports.
 * Sunday-first, six weeks; arrows move between days, Home/End to the row's ends, PageUp/PageDown a month.
 */
export function CalendarDatePicker({
  value,
  onValueChange,
  highlightRange,
  markedDates,
}: CalendarDatePickerProps): React.JSX.Element {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const [displayed, setDisplayed] = React.useState(() => monthStart(value))
  const [seenValueMonth, setSeenValueMonth] = React.useState(() => monthStart(value).getTime())
  const [focused, setFocused] = React.useState<Date | null>(null)
  const focusRequested = React.useRef(false)

  // A new value in another month brings the display along (derived state).
  const valueMonth = monthStart(value)
  if (valueMonth.getTime() !== seenValueMonth) {
    setSeenValueMonth(valueMonth.getTime())
    setDisplayed(valueMonth)
    setFocused(null)
  }

  const gridStart = addDays(displayed, -displayed.getDay())
  const days = Array.from({ length: GRID_DAYS }, (_, i) => addDays(gridStart, i))
  const inGrid = (day: Date): boolean => {
    const time = startOfDay(day).getTime()
    return time >= gridStart.getTime() && time <= days[GRID_DAYS - 1]!.getTime()
  }
  const selected = startOfDay(value)
  const tabStopKey = dayKey(
    focused && inGrid(focused) ? focused : inGrid(selected) ? selected : displayed,
  )
  const todayKey = dayKey(new Date())
  const marked = new Set((markedDates ?? []).map(dayKey))
  const rangeStart = highlightRange ? startOfDay(highlightRange.start).getTime() : 0
  const rangeEnd = highlightRange ? startOfDay(highlightRange.end).getTime() : -1
  const years = yearOptions(new Date().getFullYear(), displayed.getFullYear())

  React.useEffect(() => {
    if (!focusRequested.current || !focused) return
    focusRequested.current = false
    rootRef.current?.querySelector<HTMLElement>(`[data-date="${dayKey(focused)}"]`)?.focus()
  }, [focused, displayed])

  function showMonth(year: number, month: number): void {
    setDisplayed(new Date(year, month, 1))
    setFocused(null)
  }

  function onDayKeyDown(event: React.KeyboardEvent, day: Date): void {
    const next = keyTarget(event.key, day)
    if (!next) return
    event.preventDefault()
    focusRequested.current = true
    setFocused(next)
    setDisplayed(monthStart(next))
  }

  return (
    <div ref={rootRef} className={'text-foreground w-[308px] select-none'}>
      <div className="mb-2 flex items-center justify-between gap-1">
        <button
          type="button"
          aria-label="Previous month"
          className={STEP_BUTTON}
          onClick={() => showMonth(displayed.getFullYear(), displayed.getMonth() - 1)}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
        <div className="flex min-w-0 flex-1 items-center justify-center gap-1">
          <Select
            value={String(displayed.getMonth())}
            onValueChange={(month) => showMonth(displayed.getFullYear(), Number(month))}
          >
            <SelectTrigger aria-label="Month" className="h-11 min-w-0 flex-1 px-2 text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MONTH_NAMES.map((name, month) => (
                <SelectItem key={name} value={String(month)}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={String(displayed.getFullYear())}
            onValueChange={(year) => showMonth(Number(year), displayed.getMonth())}
          >
            <SelectTrigger aria-label="Year" className="h-11 w-[5.5rem] shrink-0 px-2 text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {years.map((year) => (
                <SelectItem key={year} value={String(year)}>
                  {year}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <button
          type="button"
          aria-label="Next month"
          className={STEP_BUTTON}
          onClick={() => showMonth(displayed.getFullYear(), displayed.getMonth() + 1)}
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div aria-live="polite" className="sr-only">
        {monthYearFormat.format(displayed)}
      </div>
      <table role="grid" className="w-full border-collapse">
        <thead>
          <tr>
            {days.slice(0, DAYS_PER_WEEK).map((day) => (
              <th
                key={day.getDay()}
                scope="col"
                aria-label={weekdayLong.format(day)}
                className="text-muted-foreground size-11 p-0 text-center text-xs font-medium"
              >
                {weekdayNarrow.format(day)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: WEEKS_SHOWN }, (_, week) => (
            <tr key={week}>
              {days.slice(week * DAYS_PER_WEEK, (week + 1) * DAYS_PER_WEEK).map((day) => {
                const key = dayKey(day)
                const time = day.getTime()
                const inRange = time >= rangeStart && time <= rangeEnd
                const isSelected = key === dayKey(selected)
                const outside = day.getMonth() !== displayed.getMonth()
                return (
                  <td key={key} className="p-0 text-center">
                    <button
                      type="button"
                      data-date={key}
                      data-marked={marked.has(key) ? 'true' : undefined}
                      data-in-range={inRange ? 'true' : undefined}
                      aria-label={dayNameFormat.format(day)}
                      aria-pressed={isSelected}
                      aria-current={key === todayKey ? 'date' : undefined}
                      tabIndex={key === tabStopKey ? 0 : -1}
                      onClick={() => onValueChange(day)}
                      onKeyDown={(event) => onDayKeyDown(event, day)}
                      className={cn(
                        `relative inline-flex size-11 items-center justify-center rounded-md text-sm ${FOCUS_RING}`,
                        outside ? 'text-muted-foreground' : 'text-foreground',
                        inRange && 'bg-accent-subtle text-accent-subtle-foreground',
                        !inRange && 'hover:bg-muted',
                        key === todayKey && 'font-bold underline',
                        isSelected && 'bg-primary text-primary-foreground hover:bg-primary',
                      )}
                    >
                      {day.getDate()}
                      {marked.has(key) && (
                        <span
                          aria-hidden="true"
                          className="absolute bottom-1 size-1 rounded-full bg-current"
                        />
                      )}
                    </button>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
