import { focusFell } from '@/components/events/focus-fell'
import { focusInPlace } from '@/lib/focus-in-place'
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

// Where the person is typing or choosing: focus there is never taken.
const IN_USE = '[data-testid="chat-popup-panel"], [role="menu"]:not([data-state="closed"])'
// How long a change to the grid is waited for.
const WAIT_MS = 5000
// What opens over the calendar: focus inside one is not a place to go back to.
const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]'
const DATE_TITLE = 'button[aria-label^="Choose date"]'

/** Where the person was on the calendar page before something opened over it. */
export interface CalendarPlace {
  readonly element: HTMLElement
  readonly spot: CalendarSpot | null
  /** The event's place among all drawn events; -1 off the events. */
  readonly index: number
}

function eventButtons(view: CalendarView, anchor: Date): Element[] {
  return drawnDays(view, anchor).flatMap(({ events }) => events.map((event) => event[0]!))
}

/** Names `element` as a place to return to; null for the page or anything in an overlay. */
export function placeOf(
  element: Element | null,
  view: CalendarView,
  anchor: Date,
): CalendarPlace | null {
  if (!(element instanceof HTMLElement) || element === document.body) return null
  if (element.closest(OVERLAY)) return null
  const spot = spotOf(element, view, anchor)
  // A chip's own actions stand for their event.
  const index = drawnDays(view, anchor)
    .flatMap(({ events }) => events)
    .findIndex((buttons) => buttons.includes(element))
  return { element, spot, index }
}

// Still open. The chat popup is non-modal and covers nothing.
const OPEN_DIALOG =
  '[role="dialog"]:not([data-state="closed"]):not([data-testid="chat-popup-panel"]), ' +
  '[role="alertdialog"]:not([data-state="closed"])'

/** The drawn event at `index`, or the last one before it; none for a place off the events. */
function eventNear(events: readonly Element[], index: number): Element | undefined {
  return index < 0 ? undefined : events[Math.min(index, events.length - 1)]
}

/**
 * Once an overlay has closed: the control the person was on, else the same event
 * redrawn, else (it was deleted) a neighboring event, else the date title.
 * Nothing moves under an open dialog, or once the person has moved focus.
 * Returns where focus was put, if anywhere.
 */
export function returnTo(
  { element, spot, index }: CalendarPlace,
  view: CalendarView,
  anchor: Date,
): Element | null {
  if (document.querySelector(OPEN_DIALOG)) return null
  const active = document.activeElement
  if (active?.closest(IN_USE)) return null
  if (active !== document.body && !active?.closest(OVERLAY)) return null
  const target = element.isConnected
    ? element
    : ((spot ? buttonFor(spot, drawnDays(view, anchor)) : undefined) ??
      eventNear(eventButtons(view, anchor), index) ??
      document.querySelector(DATE_TITLE))
  focusInPlace(target)
  return target
}

/** Calls `onChange` as the page changes until it says it is done, for a few seconds at most. */
function watchPage(onChange: () => boolean): () => void {
  const stop = (): void => {
    observer.disconnect()
    clearTimeout(timer)
  }
  const observer = new MutationObserver(() => {
    if (onChange()) stop()
  })
  const timer = setTimeout(stop, WAIT_MS)
  observer.observe(document.body, { childList: true, subtree: true })
  return stop
}

/**
 * For events that leave the calendar with no question open, as a selection's do:
 * once fewer are drawn, focus that fell goes to the one now at `index`, else the
 * date title. Returns a way to stop waiting.
 */
export function returnOnceFewer(index: number, view: CalendarView, anchor: Date): () => void {
  const before = eventButtons(view, anchor).length
  return watchPage(() => {
    const events = eventButtons(view, anchor)
    if (events.length >= before) return false
    if (focusFell() && !document.querySelector(OPEN_DIALOG)) {
      focusInPlace(eventNear(events, index) ?? document.querySelector(DATE_TITLE))
    }
    return true
  })
}

/**
 * For a delete that was refused: once the event is drawn again, focus goes back
 * to it from where `placed` says it was put, or from the page. With `goneIndex`
 * (the delete got no answer, so it may have happened) the wait goes on, and if
 * the event then leaves, focus moves to the one at that index.
 */
export function returnOnceDrawn(
  spot: CalendarSpot,
  view: CalendarView,
  anchor: Date,
  placed: () => Element | null,
  goneIndex?: number,
): () => void {
  let last: Element | null = null
  return watchPage(() => {
    // Still there: focus is the person's to move.
    if (last?.isConnected) return false
    const found = buttonFor(spot, drawnDays(view, anchor))
    if (!found && !last) return false
    const free = focusFell() || (!last && document.activeElement === placed())
    if (!free || document.querySelector(OPEN_DIALOG)) return true
    const events = eventButtons(view, anchor)
    last = found ?? eventNear(events, goneIndex!) ?? document.querySelector(DATE_TITLE)
    focusInPlace(last)
    return goneIndex === undefined || !found
  })
}
