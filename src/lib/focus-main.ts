/**
 * For when what had focus is gone and no control replaces it: focus goes to the
 * main content. Focusable from script only, and unmarked: it is a place to start
 * from, not a control, so both are undone once focus moves on.
 */
export function focusMain(): void {
  const main = document.querySelector('main')
  if (main === null) return
  main.tabIndex = -1
  main.style.outline = 'none'
  main.addEventListener(
    'blur',
    () => {
      main.removeAttribute('tabindex')
      main.style.removeProperty('outline')
    },
    { once: true },
  )
  main.focus()
}
