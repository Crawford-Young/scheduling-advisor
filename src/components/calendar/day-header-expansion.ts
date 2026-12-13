/**
 * Whether a library day-header click holds a column wide (#784).
 *
 * `@crawfordyoung/ui`'s `WeekCalendarView` widens a column to 3fr when its day
 * header is clicked (its own `expandedDayIndex`, 0.49.1 `chunk-Y5MSHI2X.mjs:950`),
 * and that expansion wins over `expandedDate` while it holds (`:963`). The
 * library reports it through no prop or callback, only through each header
 * button's `aria-pressed` (`:1392`), so this watches that: the header buttons
 * are the region's `.grid` row of buttons, the same hook `globals.css` uses to
 * tint a picked day's header. A `MutationObserver` sees a header toggle (an
 * `aria-pressed` change) and a header leaving or arriving with the grid (a
 * view switch), and `onChange` hears only real changes, starting from false.
 *
 * resyncToken interaction: none. It reads the library's header state and
 * never touches events.
 */
const HELD_HEADER_SELECTOR = "[role='region'] > .grid > button[aria-pressed='true']"

/** A callback-ref factory: attach the ref to an element that wraps `WeekCalendarView`. */
export function watchDayHeaderExpansion(
  onChange: (held: boolean) => void,
): (el: HTMLElement | null) => (() => void) | undefined {
  return (el) => {
    if (el === null) return undefined
    let held = false
    const check = (): void => {
      const next = el.querySelector(HELD_HEADER_SELECTOR) !== null
      if (next === held) return
      held = next
      onChange(next)
    }
    const observer = new MutationObserver(check)
    observer.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-pressed'],
    })
    check()
    return () => observer.disconnect()
  }
}
