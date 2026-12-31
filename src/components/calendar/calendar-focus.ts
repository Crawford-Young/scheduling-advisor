import { viewRange, type CalendarView } from '@/lib/calendar-view'

// The wrappers the calendar page puts around the library's two views.
const WEEK = '[data-testid="week-calendar"]'
const MONTH_CELL = '[data-testid="month-calendar"] [role="gridcell"]'
// The week grid holds one layer of timed events per day, in day order.
const CHIP_LAYER = `${WEEK} [data-chip-layer]`
const DAY_HEADERS = `${WEEK} button[aria-pressed]:not([data-chip-layer] *)`
// The first cell of the week grid's all-day row, which its day cells follow.
const ALL_DAY_LABEL = 'All day'

/** An event or a day of the calendar, named so it can be found again after a redraw. */
export interface CalendarSpot {
  readonly day: number
  /** Absent for the day itself. */
  readonly title?: string
  /** The event button's whole text: tells apart two events of one title. */
  readonly text?: string
  /** The focused button's own name, when it is one of an event's actions. */
  readonly action?: string | null
}

/** Where focus was when a shortcut was about to move the calendar. */
export interface HeldFocus {
  readonly from: Element
  readonly spot: CalendarSpot | null
}

interface DrawnDay {
  readonly day: number
  /** The month day number or the week's day header. */
  readonly header: Element | undefined
  /** A month day's whole cell. */
  readonly cell?: Element
  /** Each event's buttons, the event itself first. */
  readonly events: readonly (readonly Element[])[]
}

function dayAfter(date: Date, days: number): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime()
}

function isAllDayEvent(element: Element): boolean {
  const row = element.parentElement?.parentElement
  return row?.firstElementChild?.textContent === ALL_DAY_LABEL
}

function monthDays(anchor: Date): DrawnDay[] {
  const first = viewRange('month', anchor).start
  // The grid starts on the Sunday on or before the 1st.
  return Array.from(document.querySelectorAll(MONTH_CELL), (cell, index) => ({
    day: dayAfter(first, index - first.getDay()),
    header: cell.querySelector('button')!,
    cell,
    // The day number and "+N more" are named by label; an event by its text.
    events: Array.from(cell.querySelectorAll('button:not([aria-label])'), (pill) => [pill]),
  }))
}

function columnDays(view: CalendarView, anchor: Date): DrawnDay[] {
  const { start } = viewRange(view, anchor)
  const headers = document.querySelectorAll(DAY_HEADERS)
  const allDay = Array.from(document.querySelectorAll(`${WEEK} button`)).filter(isAllDayEvent)
  return Array.from(document.querySelectorAll(CHIP_LAYER), (layer, column) => ({
    day: dayAfter(start, column),
    header: headers[column],
    events: [
      ...allDay
        .filter((button) => {
          const cell = button.parentElement!
          return Array.from(cell.parentElement!.children).indexOf(cell) === column + 1
        })
        .map((button) => [button]),
      ...Array.from(layer.children, (chip) => Array.from(chip.querySelectorAll('button'))).filter(
        (buttons) => buttons.length > 0,
      ),
    ],
  }))
}

function drawnDays(view: CalendarView, anchor: Date): DrawnDay[] {
  return view === 'month' ? monthDays(anchor) : columnDays(view, anchor)
}

/** The first words on an event's button; a month pill leads with its time, kept in a span. */
function titleOf(button: Element): string {
  if (button.closest(MONTH_CELL)) {
    return Array.from(button.firstElementChild!.childNodes)
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join('')
  }
  const words = document.createTreeWalker(button, NodeFilter.SHOW_TEXT)
  return words.nextNode()!.textContent!
}

/** True on an event's button or anywhere in a month day, where Left and Right are not ours. */
export function isOnEventOrMonthDay(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(`${MONTH_CELL}, ${CHIP_LAYER}`)) return true
  return target.closest(WEEK) !== null && isAllDayEvent(target)
}

function spotOf(element: Element, view: CalendarView, anchor: Date): CalendarSpot | null {
  for (const { day, header, cell, events } of drawnDays(view, anchor)) {
    const buttons = events.find((event) => event.includes(element))
    if (buttons) {
      const main = buttons[0]!
      const action = element.getAttribute('aria-label')
      return { day, title: titleOf(main), text: main.textContent, action }
    }
    if (element === header || cell?.contains(element)) return { day }
  }
  return null
}

function isSameSpot(a: CalendarSpot | null, b: CalendarSpot | null): boolean {
  return a?.day === b?.day && a?.title === b?.title
}

/** The button now drawn for `spot`; none when it is gone or could be either of two. */
function buttonFor(spot: CalendarSpot, days: readonly DrawnDay[]): Element | undefined {
  const drawn = days.find(({ day }) => day === spot.day)
  if (!drawn) return undefined
  if (spot.title === undefined) return drawn.header
  let matches = drawn.events.filter((event) => titleOf(event[0]!) === spot.title)
  if (matches.length > 1) matches = matches.filter((event) => event[0]!.textContent === spot.text)
  const [match, other] = matches
  if (!match || other) return undefined
  return match.find((button) => button.getAttribute('aria-label') === spot.action) ?? match[0]
}

/** Notes what has focus before a shortcut moves the calendar; null when nothing does. */
export function holdFocus(view: CalendarView, anchor: Date): HeldFocus | null {
  const from = document.activeElement
  if (from === null || from === document.body) return null
  return { from, spot: spotOf(from, view, anchor) }
}

/**
 * Once the calendar has redrawn: the same event or day takes focus if it is
 * still shown, else `fallback`. A control that survived, or focus moved on
 * since, is left alone.
 */
export function restoreFocus(
  { from, spot }: HeldFocus,
  view: CalendarView,
  anchor: Date,
  fallback: HTMLElement | null,
): void {
  const active = document.activeElement
  if (active !== document.body && active !== from) return
  if (active === from && isSameSpot(spotOf(from, view, anchor), spot)) return
  const found = spot ? buttonFor(spot, drawnDays(view, anchor)) : undefined
  const target = (found as HTMLElement | undefined) ?? fallback
  target?.focus()
}
