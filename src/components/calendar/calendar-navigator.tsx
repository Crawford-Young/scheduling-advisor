'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import {
  Button,
  CalendarViewSwitcher,
  MiniMonth,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/lib/ui'
import {
  CALENDAR_VIEW_STORAGE_KEY,
  fromSwitcherValue,
  initialView,
  isTypingTarget,
  rangeTitle,
  shortcutFor,
  stepAnchor,
  switchAnchor,
  SWITCHER_LABELS,
  todayAnchor,
  toSwitcherValue,
  viewRange,
  type CalendarView,
  type ShortcutAction,
} from '@/lib/calendar-view'
import { weekParamFromDate } from '@/lib/calendar-week-param'
import { isPhoneWidth } from '@/lib/phone-width'
import { CalendarShortcutSheet } from '@/components/calendar/calendar-shortcut-sheet'

/** What the grid needs from the navigator: the range to draw and how to move it. */
export interface CalendarNav {
  readonly view: CalendarView
  /** The range's anchor (local day): the shown day, the first of 3, a day in the week or month. */
  readonly anchor: Date
  /**
   * The day a mini-month pick jumped to (cybond-specs#27), which the grid
   * marks; null until a pick and again after any other move.
   */
  readonly picked: Date | null
  /** Moves the range to `date`, keeping the view (a library nav or swipe). */
  readonly goTo: (date: Date) => void
  /** Opens `date` in Day view (a Month day or pill). */
  readonly openDay: (date: Date) => void
}

interface CalendarNavigatorProps {
  /** The validated `?view=`; absent means this device's last view, else the width default. */
  readonly initialView?: CalendarView
  /**
   * The validated `?date=` (or legacy `?week=`) as `YYYY-MM-DD`; absent means
   * the range showing today (3 days: yesterday to tomorrow).
   */
  readonly initialDate?: string
  /** Event start instants; their local days get a dot in the mini-month. */
  readonly eventStarts: readonly string[]
  /** The `c` shortcut: open the new event dialog. */
  readonly onCreate: () => void
  readonly children: (nav: CalendarNav) => React.ReactNode
}

const STEP_NOUNS: Readonly<Record<CalendarView, string>> = {
  day: 'day',
  '3day': '3 days',
  week: 'week',
  month: 'month',
}

const SHORTCUT_GUARD = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]'

/** The view this device remembered; null when storage is blocked (Safari private, a policy). */
function readStoredView(): string | null {
  try {
    return window.localStorage.getItem(CALENDAR_VIEW_STORAGE_KEY)
  } catch {
    return null
  }
}

function rememberView(view: CalendarView): void {
  try {
    window.localStorage.setItem(CALENDAR_VIEW_STORAGE_KEY, view)
  } catch {
    // Unwritable storage: the view still holds for this page load.
  }
}

function parseLocalDay(value: string): Date {
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year!, month! - 1, day!)
}

/** True when a key press may run a calendar shortcut. */
function isShortcutPress(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false
  if (isTypingTarget(event.target)) return false
  return !(event.target instanceof Element && event.target.closest(SHORTCUT_GUARD))
}

/** Opens the global search through its own Ctrl+K listener, so search stays its own owner. */
function openGlobalSearch(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
}

/**
 * The calendar's Day / 3-day / Week / Month navigation (cybond-specs#18): the
 * header (step, Today, a title that opens a mini-month, the view switcher), a
 * desktop sidebar mini-month, the keyboard shortcuts and the URL. The view and
 * anchor are app state, written to `?view=&date=` (dropping a legacy `?week=`)
 * and the view to localStorage, so this device opens on it next time. It must
 * mount on the client only (its first state reads localStorage and the width).
 *
 * resyncToken interaction: none. It only moves the range the grid draws (the
 * library's controlled `date` and `dayCount`) and names the picked day, which
 * the page marks with CSS alone; it never touches events.
 */
export function CalendarNavigator({
  initialView: urlView,
  initialDate,
  eventStarts,
  onCreate,
  children,
}: CalendarNavigatorProps): React.JSX.Element {
  const router = useRouter()
  const [view, setView] = React.useState<CalendarView>(() =>
    initialView(urlView, readStoredView(), isPhoneWidth()),
  )
  const [anchor, setAnchor] = React.useState<Date>(() =>
    initialDate === undefined ? todayAnchor(view, new Date()) : parseLocalDay(initialDate),
  )
  const [picked, setPicked] = React.useState<Date | null>(null)
  const [pickerOpen, setPickerOpen] = React.useState(false)
  const [sheetOpen, setSheetOpen] = React.useState(false)
  const titleRef = React.useRef<HTMLButtonElement>(null)
  // Bumped by openDay: a Month day or pill opens Day view and unmounts with
  // Month, so focus would fall to <body>; the title, naming the day, takes it.
  const [titleFocusRequest, setTitleFocusRequest] = React.useState(0)

  React.useEffect(() => {
    if (titleFocusRequest > 0) titleRef.current?.focus()
  }, [titleFocusRequest])

  // Every move clears the picked day except a mini-month pick, which marks it.
  function navigate(
    nextView: CalendarView,
    nextAnchor: Date,
    nextPicked: Date | null = null,
  ): void {
    setView(nextView)
    setAnchor(nextAnchor)
    setPicked(nextPicked)
    rememberView(nextView)
    const params = new URLSearchParams(window.location.search)
    params.delete('week')
    params.set('view', nextView)
    params.set('date', weekParamFromDate(nextAnchor))
    // Programmatic nav under experimental.viewTransition must run inside a
    // React transition or the browser aborts it (InvalidStateError).
    React.startTransition(() => router.replace(`?${params.toString()}`, { scroll: false }))
  }

  function openDay(date: Date): void {
    setTitleFocusRequest((count) => count + 1)
    navigate('day', date)
  }

  function pick(date: Date): void {
    setPickerOpen(false)
    navigate(view, date, date)
  }

  function switchView(nextView: CalendarView): void {
    navigate(nextView, switchAnchor(view, nextView, anchor, new Date()))
  }

  const runShortcut = React.useEffectEvent((action: ShortcutAction): void => {
    if (action.type === 'view') switchView(action.view)
    else if (action.type === 'today') navigate(view, todayAnchor(view, new Date()))
    else if (action.type === 'step') navigate(view, stepAnchor(view, anchor, action.direction))
    else if (action.type === 'create') onCreate()
    else if (action.type === 'search') openGlobalSearch()
    else setSheetOpen(true)
  })

  React.useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (!isShortcutPress(event)) return
      const action = shortcutFor(event.key)
      if (action === undefined) return
      event.preventDefault()
      runShortcut(action)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const range = viewRange(view, anchor)
  const title = rangeTitle(view, anchor)
  const noun = STEP_NOUNS[view]
  const markedDates = React.useMemo(
    () => eventStarts.map((start) => new Date(start)),
    [eventStarts],
  )

  return (
    // Grows into the page's height and hands it to the grid column, so a grid
    // that grows (Month, cybond-specs#25) fills it; the others keep theirs.
    <div className="flex grow flex-col xl:grid xl:grid-cols-[auto_minmax(0,1fr)] xl:gap-6">
      <aside aria-label="Mini calendar" className="hidden xl:block">
        <MiniMonth
          value={anchor}
          onValueChange={pick}
          highlightRange={range}
          markedDates={markedDates}
        />
      </aside>
      {/* The header lays out by its own width (a container query), not the
          viewport's: beside the expanded app sidebar a tablet has a phone's room. */}
      <div className="@container flex min-w-0 grow flex-col">
        <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-3">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-11 w-11"
              aria-label={`Previous ${noun}`}
              onClick={() => navigate(view, stepAnchor(view, anchor, -1))}
            >
              <ChevronLeft className="size-5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              onClick={() => navigate(view, todayAnchor(view, new Date()))}
            >
              Today
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-11 w-11"
              aria-label={`Next ${noun}`}
              onClick={() => navigate(view, stepAnchor(view, anchor, 1))}
            >
              <ChevronRight className="size-5" aria-hidden="true" />
            </Button>
          </div>
          {/* A zero-basis slot: a long title wraps inside its 44px button
              instead of taking a row of its own. Under a 600px header the
              switcher takes the second row, so the title keeps ~150px (two
              lines) or more and the header CalendarHeaderSkeleton's height. */}
          <div className="min-w-0 flex-1">
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <Button
                  ref={titleRef}
                  type="button"
                  variant="ghost"
                  className="h-11 max-w-full justify-start px-2 text-left text-base leading-tight font-semibold whitespace-normal"
                  aria-label={`Choose date, ${title}`}
                >
                  {title}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" aria-label="Choose date" className="w-auto p-3">
                {/* 44px day and month buttons: this picker is the phone's way in. */}
                <MiniMonth
                  value={anchor}
                  onValueChange={pick}
                  highlightRange={range}
                  markedDates={markedDates}
                  className="w-[308px] [&_button]:size-11 [&_th]:size-11"
                />
              </PopoverContent>
            </Popover>
          </div>
          <span className="sr-only" aria-live="polite">
            {title}
          </span>
          <CalendarViewSwitcher
            value={toSwitcherValue(view)}
            onValueChange={(next) => switchView(fromSwitcherValue(next))}
            labels={SWITCHER_LABELS}
            size="lg"
            className="@max-[600px]:w-full @min-[600px]:ml-auto [&>button]:px-3 @max-[600px]:[&>button]:flex-1"
          />
        </div>
        {children({
          view,
          anchor,
          picked,
          goTo: (date) => navigate(view, date),
          openDay,
        })}
      </div>
      <CalendarShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </div>
  )
}
