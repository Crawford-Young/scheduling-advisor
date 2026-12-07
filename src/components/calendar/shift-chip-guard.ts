/**
 * Shift on an event chip is a plain press (cybond-specs#26).
 *
 * `@crawfordyoung/ui`'s `WeekCalendarView` turns a Shift press on a chip into
 * a silent "recurrence select": on release it edits the event with
 * `recurrenceDays` and draws phantom copies (`<id>:recur:<date>`) on every day
 * dragged across, all tied to the first event. The app has no such feature, so
 * the press is caught in the capture phase on a wrapper around the calendar,
 * stopped, and re-dispatched on the same target as an identical press without
 * Shift: the chip's bubble-phase React `onPointerDown` then starts a normal
 * move (or, with no movement, the click opens the popover). Holding Shift
 * after the press changes nothing for a move.
 *
 * Only the chip's trigger button (Radix `PopoverTrigger`, `aria-haspopup`
 * "dialog") is touched: an empty cell keeps Shift (Shift-drag there makes one
 * event per day) and a resize handle (`data-resize`) ignores Shift anyway.
 *
 * resyncToken interaction: none. It changes which gesture the library starts,
 * not what it renders; the move it starts ends in `refreshAndResync()` like
 * any other.
 */
const CHIP_SELECTOR = 'button[aria-haspopup="dialog"]'
const RESIZE_SELECTOR = '[data-resize]'

function handlePointerDown(event: PointerEvent): void {
  if (!event.shiftKey) return
  // A pointer event that reaches the wrapper targets the wrapper or an element in it.
  const target = event.target as Element
  if (target.closest(RESIZE_SELECTOR) !== null || target.closest(CHIP_SELECTOR) === null) return
  event.stopPropagation()
  const plain = new PointerEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: event.view,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    button: event.button,
    buttons: event.buttons,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    shiftKey: false,
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    isPrimary: event.isPrimary,
    width: event.width,
    height: event.height,
    pressure: event.pressure,
  })
  target.dispatchEvent(plain)
  if (plain.defaultPrevented) event.preventDefault()
}

/** A callback ref: attach to the element that wraps `WeekCalendarView`. */
export function guardShiftOnChips(el: HTMLElement | null): (() => void) | undefined {
  if (el === null) return undefined
  el.addEventListener('pointerdown', handlePointerDown, { capture: true })
  return () => el.removeEventListener('pointerdown', handlePointerDown, { capture: true })
}
