/**
 * As a `ref`, focuses what replaced the thing that had focus. React's `autoFocus`
 * does nothing on a link. Give the link an `aria-describedby`, so what happened
 * is read out with it.
 */
export function focusOnMount(element: HTMLElement | null): void {
  element?.focus()
}

/** Focus `main` (made focusable without joining the tab order) so focus never drops to body. */
export function focusMain(): void {
  const main = document.querySelector('main')
  if (main === null) return
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1
  main.focus()
}
