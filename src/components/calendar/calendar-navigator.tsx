'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import {
  Button,
  CalendarViewSwitcher,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  MiniMonth,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/lib/ui'
import {
  anchorFromUrlDate,
  calendarViewStorageKey,
  RETIRED_CALENDAR_VIEW_STORAGE_KEY,
  fromSwitcherValue,
  initialView,
  isTypingTarget,
  rangeTitle,
  shortcutFor,
  SLEEP_TOGGLE_LABEL,
  stepAnchor,
  SWITCHER_LABELS,
  todayAnchor,
  toSwitcherValue,
  urlDate,
  viewRange,
  type CalendarView,
  type ShortcutAction,
} from '@/lib/calendar-view'
import { weekParamFromDate } from '@/lib/calendar-week-param'
import { isPhoneWidth, PHONE_QUERY } from '@/lib/phone-width'
import { useMediaQuery } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { CalendarShortcutSheet } from '@/components/calendar/calendar-shortcut-sheet'

/** What the grid needs from the navigator: the range to draw and how to move it. */
export interface CalendarNav {
  readonly view: CalendarView
  /**
   * The range's anchor (local day): the shown day, the middle of 3, the second
   * day of the rolling week (#754), a day in the month.
   */
  readonly anchor: Date
  /**
   * The day a mini-month pick jumped to (cybond-specs#27), which the grid
   * marks; null until a pick and again after any other move.
   */
  readonly picked: Date | null
  /**
   * Today's local day (`YYYY-MM-DD`) while Today has widened its column in
   * Week or 3 days (#762); undefined at equal widths. Transient: any other
   * move, or Today again, clears it, and it is never in the URL.
   */
  readonly expandedDate: string | undefined
  /** Moves the range to `date`, keeping the view (a library nav or swipe). */
  readonly goTo: (date: Date) => void
  /** Opens `date` in Day view (a Month day or pill). */
  readonly openDay: (date: Date) => void
  /**
   * The library's report of a day-header click holding a column (its day) or
   * letting go (null): `WeekCalendarView`'s `onExpandedDayChange` (#791).
   */
  readonly onExpandedDayChange: (day: Date | null) => void
}

interface CalendarNavigatorProps {
  /** The validated `?view=`; absent means this width's last view here, else its default. */
  readonly initialView?: CalendarView
  /**
   * The validated `?date=` (or legacy `?week=`) as `YYYY-MM-DD`; absent means
   * the range showing today (3 days: yesterday to tomorrow; Week: yesterday to
   * today + 5). In 3 days it is the middle day. With `?view=week` it is the
   * window's first day (#754); with no view, the day to show (Week: second).
   */
  readonly initialDate?: string
  /** Event start instants; their local days get a dot in the mini-month. */
  readonly eventStarts: readonly string[]
  /** The `c` shortcut: open the new event dialog. */
  readonly onCreate: () => void
  /** Whether the grid shows the sleeping hours; a phone switches it from the view menu. */
  readonly showSleep: boolean
  readonly onShowSleepChange: (show: boolean) => void
  /** The page's Add menu, which a phone's one-row header ends with (desktop keeps it above). */
  readonly addMenu: React.ReactNode
  readonly children: (nav: CalendarNav) => React.ReactNode
}

const STEP_NOUNS: Readonly<Record<CalendarView, string>> = {
  day: 'day',
  '3day': '3 days',
  week: 'week',
  month: 'month',
}

/** The phone view menu's items, in the desktop switcher's order and wording. */
const VIEW_LABELS: Readonly<Record<CalendarView, string>> = {
  day: 'Day',
  '3day': '3 days',
  week: 'Week',
  month: 'Month',
}
const VIEW_ORDER: readonly CalendarView[] = ['day', '3day', 'week', 'month']

/**
 * The views whose Today also widens today's column (#762), the library's
 * `expandedDate` day counts. Day and Month keep a plain Today.
 */
const TODAY_WIDENS: ReadonlySet<CalendarView> = new Set<CalendarView>(['3day', 'week'])

/**
 * A phone's step buttons: 44px tall but narrower, and (with no gap beside
 * Today and a tighter Today and title padding) they leave the title ~104px,
 * two lines of the longest range ("Dec 31, 2026 – Jan 2, 2027") at 375px.
 */
const STEP_PHONE_WIDTH = 'w-9'

// The switcher option that is showing now.
const CHECKED_OPTION_SELECTOR = '[role="radio"][aria-checked="true"]'
const SHORTCUT_GUARD = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]'

/**
 * The view this device remembered at its current width; null when storage is
 * blocked (Safari private, a policy).
 */
function readStoredView(phone: boolean): string | null {
  try {
    return window.localStorage.getItem(calendarViewStorageKey(phone))
  } catch {
    return null
  }
}

/**
 * Stores a deliberately picked view (the view menu, a view key, the switcher)
 * for the width the window has at the pick, which may not be the one it
 * mounted at. Never called for a move that is not a pick: a step, Today, a
 * swipe, a picked date or a drill into a day from Month (owner ruling, #246).
 */
function rememberView(view: CalendarView): void {
  try {
    window.localStorage.setItem(calendarViewStorageKey(isPhoneWidth()), view)
  } catch {
    // Unwritable storage: the view still holds for this page load.
  }
}

/** Drops the shared key every width used before the per-width split; it is never read. */
function forgetRetiredView(): void {
  try {
    window.localStorage.removeItem(RETIRED_CALENDAR_VIEW_STORAGE_KEY)
  } catch {
    // Blocked storage holds nothing to drop.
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
 * and a deliberately picked view (never a drill into a day) to localStorage,
 * per width (phone or desktop), so this device opens on it next time at that width. It must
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
  showSleep,
  onShowSleepChange,
  addMenu,
  children,
}: CalendarNavigatorProps): React.JSX.Element {
  const router = useRouter()
  const phone = useMediaQuery(PHONE_QUERY)
  const [view, setView] = React.useState<CalendarView>(() => {
    const phoneWidth = isPhoneWidth()
    return initialView(urlView, readStoredView(phoneWidth), phoneWidth)
  })
  const [anchor, setAnchor] = React.useState<Date>(() =>
    initialDate === undefined
      ? todayAnchor(new Date())
      : anchorFromUrlDate(urlView, parseLocalDay(initialDate)),
  )
  const [picked, setPicked] = React.useState<Date | null>(null)
  const [expandedDate, setExpandedDate] = React.useState<string | undefined>(undefined)
  // A library day-header click holds a column (#784): its 3fr wins over
  // expandedDate, so Today reads not pressed while it holds. The library
  // reports the hold and its end (#791), but not its own unmount: Month
  // unmounts the grid, so navigate drops the hold there.
  const [headerHeld, setHeaderHeld] = React.useState(false)
  const onExpandedDayChange = React.useCallback(
    (day: Date | null) => setHeaderHeld(day !== null),
    [],
  )
  const [pickerOpen, setPickerOpen] = React.useState(false)
  const [sheetOpen, setSheetOpen] = React.useState(false)
  const titleRef = React.useRef<HTMLButtonElement>(null)
  // Bumped by openDay: a Month day or pill opens Day view and unmounts with
  // Month, so focus would fall to <body>; the title, naming the day, takes it.
  const [titleFocusRequest, setTitleFocusRequest] = React.useState(0)

  React.useEffect(() => {
    if (titleFocusRequest > 0) titleRef.current?.focus()
  }, [titleFocusRequest])

  React.useEffect(forgetRetiredView, [])

  // Today's wider column never outlives its day (#784): at the local midnight
  // after the widened day, equal widths return and the next Today widens the
  // new day. The delay comes from that day's key, so an effect that runs after
  // midnight resets at once instead of a day late.
  React.useEffect(() => {
    if (expandedDate === undefined) return
    const dayAfter = parseLocalDay(expandedDate)
    dayAfter.setDate(dayAfter.getDate() + 1)
    const id = window.setTimeout(
      () => setExpandedDate(undefined),
      Math.max(0, dayAfter.getTime() - Date.now()),
    )
    return () => window.clearTimeout(id)
  }, [expandedDate])

  // Every move clears the picked day except a mini-month pick, which marks it,
  // and today's wider column except Today, which sets it (#762).
  function navigate(
    nextView: CalendarView,
    nextAnchor: Date,
    nextPicked: Date | null = null,
    nextExpandedDate?: string,
  ): void {
    setView(nextView)
    setAnchor(nextAnchor)
    setPicked(nextPicked)
    setExpandedDate(nextExpandedDate)
    if (nextView === 'month') setHeaderHeld(false)
    const params = new URLSearchParams(window.location.search)
    params.delete('week')
    params.set('view', nextView)
    params.set('date', weekParamFromDate(urlDate(nextView, nextAnchor)))
    // Programmatic nav under experimental.viewTransition must run inside a
    // React transition or the browser aborts it (InvalidStateError).
    React.startTransition(() => router.replace(`?${params.toString()}`, { scroll: false }))
  }

  // Today (and `t`): the range holding today; in Week and 3 days it also
  // widens today's column, and a press while today shows widened restores
  // equal widths (#762). A day left widened past midnight (a late reset) or
  // hidden under a held header click is not showing, so Today widens (#784).
  function goToday(): void {
    const now = new Date()
    const todayKey = weekParamFromDate(now)
    const showing = expandedDate === todayKey && !headerHeld
    const widen = TODAY_WIDENS.has(view) && !showing
    navigate(view, todayAnchor(now), null, widen ? todayKey : undefined)
  }

  function openDay(date: Date): void {
    setTitleFocusRequest((count) => count + 1)
    navigate('day', date)
  }

  function pick(date: Date): void {
    setPickerOpen(false)
    navigate(view, date, date)
  }

  // A deliberate pick (view menu, view keys, switcher). It remembers the view,
  // as does rememberRepick below; nothing else does.
  function switchView(nextView: CalendarView): void {
    rememberView(nextView)
    navigate(nextView, anchor)
  }

  // The switcher reports nothing when its checked option is clicked again, so
  // that pick is caught here. A click on another option is not yet checked when
  // it bubbles up, so it stays with switchView.
  function rememberRepick(event: React.MouseEvent<HTMLElement>): void {
    // A click's target is always an element.
    const target = event.target as Element
    if (target.closest(CHECKED_OPTION_SELECTOR)) rememberView(view)
  }

  const runShortcut = React.useEffectEvent((action: ShortcutAction): void => {
    if (action.type === 'view') switchView(action.view)
    else if (action.type === 'today') goToday()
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
  const todayKey = weekParamFromDate(new Date())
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
        <div
          className={cn('mb-4 flex items-center', phone ? 'gap-1' : 'flex-wrap gap-x-2 gap-y-3')}
        >
          <div className={cn('flex shrink-0 items-center', !phone && 'gap-1')}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn('h-11', phone ? STEP_PHONE_WIDTH : 'w-11')}
              aria-label={`Previous ${noun}`}
              onClick={() => navigate(view, stepAnchor(view, anchor, -1))}
            >
              <ChevronLeft className="size-5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="outline"
              className={cn('h-11', phone && 'px-2')}
              // A toggle only where Today widens a column (#762), pressed only
              // while today is the wide column: a held header click wins, and a
              // day left widened past midnight is not today (#784).
              aria-pressed={
                TODAY_WIDENS.has(view) ? expandedDate === todayKey && !headerHeld : undefined
              }
              onClick={goToday}
            >
              Today
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn('h-11', phone ? STEP_PHONE_WIDTH : 'w-11')}
              aria-label={`Next ${noun}`}
              onClick={() => navigate(view, stepAnchor(view, anchor, 1))}
            >
              <ChevronRight className="size-5" aria-hidden="true" />
            </Button>
          </div>
          {/* A zero-basis slot: a long title wraps inside its 44px button
              instead of taking a row of its own. Under a 600px header the
              switcher takes the second row, so the title keeps ~150px (two
              lines) or more and the header CalendarHeaderSkeleton's height;
              a phone's one row sets it a step smaller to fit two lines, in a
              flex slot: as an inline box on a text line the button would sit
              on the baseline and the strut's descender would make the row 45px. */}
          <div className={cn('min-w-0 flex-1', phone && 'flex')}>
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <Button
                  ref={titleRef}
                  type="button"
                  variant="ghost"
                  className={cn(
                    'h-11 max-w-full justify-start text-left leading-tight font-semibold whitespace-normal',
                    phone ? 'px-1 text-sm' : 'px-2 text-base',
                  )}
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
          {phone ? (
            <>
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-11 w-11 shrink-0"
                    aria-label={`Calendar view, ${VIEW_LABELS[view]}`}
                  >
                    <CalendarDays className="size-5" aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuRadioGroup value={view}>
                    {VIEW_ORDER.map((item) => (
                      <DropdownMenuRadioItem
                        key={item}
                        value={item}
                        className="min-h-11"
                        onSelect={() => switchView(item)}
                      >
                        {VIEW_LABELS[item]}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem
                    className="min-h-11"
                    checked={showSleep}
                    onCheckedChange={onShowSleepChange}
                  >
                    {SLEEP_TOGGLE_LABEL}
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {addMenu}
            </>
          ) : (
            <CalendarViewSwitcher
              value={toSwitcherValue(view)}
              onValueChange={(next) => switchView(fromSwitcherValue(next))}
              onClick={rememberRepick}
              labels={SWITCHER_LABELS}
              size="lg"
              className="@max-[600px]:w-full @min-[600px]:ml-auto [&>button]:px-3 @max-[600px]:[&>button]:flex-1"
            />
          )}
        </div>
        {children({
          view,
          anchor,
          picked,
          expandedDate,
          goTo: (date) => navigate(view, date),
          openDay,
          onExpandedDayChange,
        })}
      </div>
      <CalendarShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </div>
  )
}
