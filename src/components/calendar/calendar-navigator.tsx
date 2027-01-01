'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { CalendarDays, ChevronLeft, ChevronRight, Moon } from 'lucide-react'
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
  Label,
  MiniMonth,
  MiniMonthSelectHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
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
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { CalendarShortcutSheet } from '@/components/calendar/calendar-shortcut-sheet'
import {
  holdFocus,
  isOnEventOrMonthDay,
  restoreFocus,
  type HeldFocus,
} from '@/components/calendar/calendar-focus'

/** What the grid needs from the navigator: the range to draw and how to move it. */
export interface CalendarNav {
  readonly view: CalendarView
  /**
   * The range's anchor (local day): the shown day, the middle of 3, the second
   * day of the rolling week (#754), a day in the month.
   */
  readonly anchor: Date
  /**
   * The day a month-calendar pick jumped to (cybond-specs#27), which the grid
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
  /** Event start instants; their local days get a dot in the month calendar. */
  readonly eventStarts: readonly string[]
  /** The `c` shortcut: open the new event dialog. */
  readonly onCreate: () => void
  /**
   * Whether the grid shows the sleeping hours: a switch in the header from md,
   * the view menu's item on a phone or under a 43rem header.
   */
  readonly showSleep: boolean
  readonly onShowSleepChange: (show: boolean) => void
  /** The page's Add button, which the one-row header ends with at every width (#803). */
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
 * A mouse hovering the title opens the month calendar after this pause, and
 * leaving closes a calendar that hover opened after the second (enough to cross
 * the gap onto it). Click, Enter, Space and focus inside make it stay.
 */
export const HOVER_OPEN_DELAY_MS = 150
export const HOVER_CLOSE_DELAY_MS = 250

/*
 * From md the header is ONE row at every width of its own (#803), chosen by
 * container queries on its column, not the viewport: the expanded app sidebar
 * takes a varying share of the window (the header spans the whole content
 * width: no month-calendar column beside it since #47, so beside the expanded
 * ~304px sidebar (w-64 is 256px, plus 48px of main's sm:p-6 padding) a 1280px window gives it ~976px, 61rem). From 53rem (about
 * 1152px and up) it holds the switcher and the labelled sleeping-hours switch;
 * from 43rem (about 992px, so 1024px) the switch's label folds to a moon and
 * the switcher's options pad tighter; under 43rem (768 to ~990px beside the
 * sidebar) both fold into the phone's view menu. Each tier leaves the title
 * room for two lines of the longest range. Literal strings, so Tailwind finds
 * the classes.
 */
const WIDE_ONLY = '@max-[43rem]:hidden'
const NARROW_ONLY = '@min-[43rem]:hidden'

const SWITCHER_PADDING = '[&>button]:px-2 @min-[53rem]:[&>button]:px-3'
const LABEL_WIDEST_ONLY = '@max-[53rem]:sr-only'
const MOON_UNDER_WIDEST = '@min-[53rem]:hidden'

/**
 * A row of buttons as one bordered control. Each button carries its own border,
 * but only the first a left one: overlapping two borders would take a pixel off
 * the earlier button's 44px target. The focused one is lifted so the next one
 * never covers its ring. Hover is a neutral fill,
 * not the outline button's solid accent, so Add stays the one filled button; it
 * needs a pointer that hovers, or a tapped button would stay filled.
 */
const JOINED_GROUP = [
  'gap-0 [&>button]:relative [&>button]:rounded-none [&>button]:border [&>button]:border-input',
  '[&>button:first-child]:rounded-l [&>button:last-child]:rounded-r',
  '[&>button:not(:first-child)]:border-l-0 [&>button:focus-visible]:z-10',
  '[@media(hover:hover)]:[&>button:hover]:bg-secondary',
  '[@media(hover:hover)]:[&>button:hover]:text-foreground',
].join(' ')

/**
 * The chosen button of a joined group (the view showing, or a Today that is
 * holding its column wide): a raised fill and an accent bar, not the library's
 * accent tint and outline, which a joined button would draw on three sides. The
 * bar is a border, which forced colours keep.
 */
const MARKED_IN_GROUP = [
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:border-input',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:bg-secondary',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:text-foreground',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:after:absolute',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:after:inset-x-2',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:after:bottom-0',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:after:border-b-2',
  '[&>button:is([aria-checked=true],[aria-pressed=true])]:after:border-accent-text',
].join(' ')

// Left and Right belong to whatever has focus on an event or a month day.
const ARROW_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight'])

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

/** One URL's view and date, as compared between a write and what comes back. */
function urlKey(view: CalendarView | undefined, date: string | undefined): string {
  return `${view ?? ''}|${date ?? ''}`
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
 * header (step, Today, a title that opens a month calendar with month and year
 * selects, on click, Enter, Space or a mouse hover, the view switcher), the
 * keyboard shortcuts and the URL. The view and anchor are app state, written
 * to `?view=&date=` (dropping a legacy `?week=`) and a deliberately picked view
 * (never a drill into a day) to localStorage, per width (phone or desktop), so
 * this device opens on it next time at that width. It must mount on the client only (its first state reads localStorage and the width).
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
  // Hover-opened picker bookkeeping: set while the open came from a mouse
  // hover alone; any click, focus or pointer press inside makes it ordinary.
  const hoverOpened = React.useRef(false)
  const pickerRef = React.useRef<HTMLDivElement>(null)
  const skipRefocus = React.useRef(false)
  const hoverTimer = React.useRef<number | undefined>(undefined)
  const [sheetOpen, setSheetOpen] = React.useState(false)
  const sheetOpener = React.useRef<HTMLElement | null>(null)
  const sleepSwitchId = React.useId()
  const titleRef = React.useRef<HTMLButtonElement>(null)
  // Bumped by openDay: a Month day or pill opens Day view and unmounts with
  // Month, so focus would fall to <body>; the title, naming the day, takes it.
  const [titleFocusRequest, setTitleFocusRequest] = React.useState(0)

  React.useEffect(() => {
    if (titleFocusRequest > 0) titleRef.current?.focus()
  }, [titleFocusRequest])

  // A view or date key can unmount the focused event or day; what had focus is
  // noted at the press and restored once the new range is drawn.
  const [heldFocus, setHeldFocus] = React.useState<HeldFocus | null>(null)
  const restoreHeldFocus = React.useEffectEvent((held: HeldFocus): void => {
    restoreFocus(held, view, anchor, titleRef.current)
  })

  React.useEffect(() => {
    if (heldFocus) restoreHeldFocus(heldFocus)
  }, [heldFocus])

  React.useEffect(forgetRetiredView, [])

  React.useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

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

  // The page stays mounted when only its query changes (a search result, a
  // link, Back), so the range follows a changed URL. Its own writes come back
  // the same way, late ones included, and must not move the grid back.
  const currentUrl = urlKey(urlView, initialDate)
  const seenUrl = React.useRef(currentUrl)
  const pendingWrites = React.useRef<string[]>([])
  const followUrl = React.useEffectEvent((): void => {
    if (currentUrl === seenUrl.current) return
    seenUrl.current = currentUrl
    const echo = pendingWrites.current.indexOf(currentUrl)
    if (echo >= 0) {
      pendingWrites.current.splice(0, echo + 1)
      return
    }
    pendingWrites.current = []
    const nextView = urlView ?? view
    show(
      nextView,
      initialDate === undefined
        ? todayAnchor(new Date())
        : anchorFromUrlDate(urlView, parseLocalDay(initialDate)),
    )
  })

  React.useEffect(() => followUrl(), [currentUrl])

  // Every move clears the picked day except a month-calendar pick, which marks it,
  // and today's wider column except Today, which sets it (#762).
  function show(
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
  }

  function navigate(
    nextView: CalendarView,
    nextAnchor: Date,
    nextPicked: Date | null = null,
    nextExpandedDate?: string,
  ): void {
    show(nextView, nextAnchor, nextPicked, nextExpandedDate)
    const date = weekParamFromDate(urlDate(nextView, nextAnchor))
    const written = urlKey(nextView, date)
    // Writing the URL already showing brings nothing back, and supersedes
    // whatever was still on its way.
    // A repeat of a pending write moves to the end, since only the latest echoes.
    if (written === seenUrl.current) pendingWrites.current = []
    else
      pendingWrites.current = [...pendingWrites.current.filter((key) => key !== written), written]
    const params = new URLSearchParams(window.location.search)
    params.delete('week')
    params.set('view', nextView)
    params.set('date', date)
    // Programmatic nav under view transitions must run inside a React
    // transition or the browser aborts it (InvalidStateError).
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

  function onPickerOpenChange(open: boolean): void {
    window.clearTimeout(hoverTimer.current)
    hoverOpened.current = false
    setPickerOpen(open)
  }

  // Only a mouse hovers; touch and pen reach the picker by tap.
  function onPickerHoverEnter(event: React.PointerEvent): void {
    if (event.pointerType !== 'mouse') return
    window.clearTimeout(hoverTimer.current)
    if (pickerOpen) return
    hoverTimer.current = window.setTimeout(() => {
      hoverOpened.current = true
      setPickerOpen(true)
    }, HOVER_OPEN_DELAY_MS)
  }

  function onPickerHoverLeave(event: React.PointerEvent): void {
    if (event.pointerType !== 'mouse') return
    window.clearTimeout(hoverTimer.current)
    if (!hoverOpened.current) return
    hoverTimer.current = window.setTimeout(() => {
      hoverOpened.current = false
      skipRefocus.current = true
      setPickerOpen(false)
    }, HOVER_CLOSE_DELAY_MS)
  }

  // Using the picker (a press or focus inside) or a click on the title keeps
  // it open, however it opened.
  function keepPickerOpen(): void {
    hoverOpened.current = false
  }

  function pick(date: Date): void {
    onPickerOpenChange(false)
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
    if (action.type === 'view' || action.type === 'today' || action.type === 'step') {
      setHeldFocus(holdFocus(view, anchor))
    }
    if (action.type === 'view') switchView(action.view)
    else if (action.type === 'today') goToday()
    else if (action.type === 'step') navigate(view, stepAnchor(view, anchor, action.direction))
    else if (action.type === 'create') onCreate()
    else if (action.type === 'search') openGlobalSearch()
    else {
      sheetOpener.current = document.activeElement as HTMLElement | null
      setSheetOpen(true)
    }
  })

  React.useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (!isShortcutPress(event)) return
      if (ARROW_KEYS.has(event.key) && isOnEventOrMonthDay(event.target)) return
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
  const narrowTitle = rangeTitle(view, anchor, true)
  // The button's name holds whichever title shows (WCAG 2.5.3).
  const titleName = narrowTitle === title ? title : `${title} (${narrowTitle})`
  const noun = STEP_NOUNS[view]
  const todayKey = weekParamFromDate(new Date())
  const markedDates = React.useMemo(
    () => eventStarts.map((start) => new Date(start)),
    [eventStarts],
  )

  return (
    // Grows into the page's height and hands it to the grid column, so a grid
    // that grows (Month, cybond-specs#25) fills it; the others keep theirs.
    <div className="flex grow flex-col">
      {/* The header lays out by its own width (a container query), not the
          viewport's: beside the expanded app sidebar a tablet has a phone's room. */}
      <div className="@container flex min-w-0 grow flex-col">
        {/* One row at every width (#803): the steps, the title, the view
            controls and Add. */}
        <div
          className={cn(
            'mb-4 flex items-center max-[20rem]:flex-wrap',
            phone ? 'gap-0.5' : 'gap-2',
          )}
        >
          <div
            role="group"
            aria-label="Move the date"
            className={cn('flex shrink-0 items-center', JOINED_GROUP, MARKED_IN_GROUP)}
          >
            <IconTooltip label={`Previous ${noun}`}>
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-11 w-11"
                aria-label={`Previous ${noun}`}
                onClick={() => navigate(view, stepAnchor(view, anchor, -1))}
              >
                <ChevronLeft className="size-5" aria-hidden="true" />
              </Button>
            </IconTooltip>
            <Button
              type="button"
              variant="outline"
              // Tighter than the button's own padding, for the title's room: two
              // lines of the longest range ("Dec 31, 2026 – Jan 2, 2027") at
              // 375px, and ~140px at 53rem beside Add's word.
              className={cn('h-11', phone ? 'px-1.5' : 'px-3')}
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
            <IconTooltip label={`Next ${noun}`}>
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-11 w-11"
                aria-label={`Next ${noun}`}
                onClick={() => navigate(view, stepAnchor(view, anchor, 1))}
              >
                <ChevronRight className="size-5" aria-hidden="true" />
              </Button>
            </IconTooltip>
          </div>
          {/* A zero-basis slot: a long title wraps inside its 44px button
              instead of taking a row of its own. Each width tier (WIDE_ONLY)
              leaves it ~140px or more, two tight lines of the longest range,
              so the header keeps CalendarHeaderSkeleton's height (a phone's
              row sets it a step smaller). A flex slot: as an inline box on a
              text line the button would sit on the baseline and the strut's
              descender would make the row 45-46px. */}
          <div className="flex min-w-0 flex-1 max-[20rem]:basis-full">
            <Popover open={pickerOpen} onOpenChange={onPickerOpenChange}>
              <PopoverTrigger
                asChild
                // A click on a hover-opened picker keeps it (instead of toggling it shut).
                onClick={(event) => {
                  if (!hoverOpened.current) return
                  hoverOpened.current = false
                  event.preventDefault()
                  // The hover open skipped the autofocus: do what an ordinary open does.
                  pickerRef.current
                    ?.querySelector<HTMLElement>('[data-date][tabindex="0"]')
                    ?.focus()
                }}
                onPointerEnter={onPickerHoverEnter}
                onPointerLeave={onPickerHoverLeave}
              >
                <Button
                  ref={titleRef}
                  type="button"
                  variant="ghost"
                  className={cn(
                    'h-11 max-w-full justify-start text-left font-semibold whitespace-normal',
                    phone ? 'px-1 text-sm' : 'px-2 text-base',
                    // After the size: tailwind-merge drops a leading-* that a
                    // text-* follows, and text-base's 24px lines overflow 44px.
                    'leading-tight',
                  )}
                  aria-label={`Choose date, ${titleName}`}
                >
                  {narrowTitle === title ? (
                    title
                  ) : (
                    <>
                      <span className={WIDE_ONLY}>{title}</span>
                      <span className={NARROW_ONLY}>{narrowTitle}</span>
                    </>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                ref={pickerRef}
                align="start"
                aria-label="Choose date"
                className="w-auto p-3"
                // A hover open leaves focus where it is; the close it makes does too.
                onOpenAutoFocus={(event) => {
                  if (hoverOpened.current) event.preventDefault()
                }}
                onCloseAutoFocus={(event) => {
                  if (!skipRefocus.current) return
                  skipRefocus.current = false
                  event.preventDefault()
                }}
                onPointerEnter={onPickerHoverEnter}
                onPointerLeave={onPickerHoverLeave}
                onPointerDownCapture={keepPickerOpen}
                onFocusCapture={keepPickerOpen}
              >
                {/* 44px controls: this picker is the phone's way in. */}
                <MiniMonth
                  size="touch"
                  value={anchor}
                  onValueChange={pick}
                  highlightRange={range}
                  markedDates={markedDates}
                  renderHeader={(header) => <MiniMonthSelectHeader {...header} />}
                />
              </PopoverContent>
            </Popover>
          </div>
          <span className="sr-only" aria-live="polite">
            {title}
          </span>
          <DropdownMenu modal={false}>
            <IconTooltip label="Calendar view">
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('h-11 w-11 shrink-0', !phone && NARROW_ONLY)}
                  aria-label={`Calendar view, ${VIEW_LABELS[view]}`}
                >
                  <CalendarDays className="size-5" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
            </IconTooltip>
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
          {!phone && (
            <>
              <CalendarViewSwitcher
                value={toSwitcherValue(view)}
                onValueChange={(next) => switchView(fromSwitcherValue(next))}
                onClick={rememberRepick}
                labels={SWITCHER_LABELS}
                size="lg"
                className={cn(
                  'shrink-0',
                  JOINED_GROUP,
                  MARKED_IN_GROUP,
                  WIDE_ONLY,
                  SWITCHER_PADDING,
                )}
              />
              {/* The switch is named by its aria-label at every width; the
                  visible label is the text from 53rem and a moon under it. */}
              <div className={cn('mx-2 flex shrink-0 items-center gap-2', WIDE_ONLY)}>
                <Switch
                  id={sleepSwitchId}
                  checked={showSleep}
                  onCheckedChange={onShowSleepChange}
                  aria-label={SLEEP_TOGGLE_LABEL}
                />
                <Label
                  htmlFor={sleepSwitchId}
                  title={SLEEP_TOGGLE_LABEL}
                  className="cursor-pointer text-xs"
                >
                  <Moon className={cn('size-4', MOON_UNDER_WIDEST)} aria-hidden="true" />
                  <span className={LABEL_WIDEST_ONLY}>{SLEEP_TOGGLE_LABEL}</span>
                </Label>
              </div>
            </>
          )}
          {addMenu}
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
      <CalendarShortcutSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          sheetOpener.current?.focus()
        }}
      />
    </div>
  )
}
