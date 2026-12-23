/** Focus `main` (made focusable without joining the tab order) so focus never drops to body. */
export function focusMain(): void {
  const main = document.querySelector('main')
  if (main === null) return
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1
  main.focus()
}
