/** Whether nothing on the page has focus, as when the focused control left it. */
export function focusFell(): boolean {
  return document.activeElement === null || document.activeElement === document.body
}

/** The Events page's heading: there whatever the list holds, so focus can always go there. */
export const PAGE_HEADING_ID = 'events-heading'

/** Focuses the first target that takes it (a hidden one does not), else the page's heading. */
export function focusOrHeading(...targets: readonly (HTMLElement | null)[]): void {
  for (const target of targets) {
    target?.focus()
    if (!focusFell()) return
  }
  document.getElementById(PAGE_HEADING_ID)?.focus()
}
