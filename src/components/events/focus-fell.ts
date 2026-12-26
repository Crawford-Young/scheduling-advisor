/** Whether nothing on the page has focus, as when the focused control left it. */
export function focusFell(): boolean {
  return document.activeElement === null || document.activeElement === document.body
}
