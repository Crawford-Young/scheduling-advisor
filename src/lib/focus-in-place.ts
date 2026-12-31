/**
 * Focus moved from script. A keyboard user is scrolled to where it lands; after
 * a mouse or touch press the page stays where it is.
 */
let byPointer = false

function note(type: string, pressed: boolean): void {
  // No document on the server, where the same modules are read.
  globalThis.document?.addEventListener(type, () => (byPointer = pressed), true)
}

note('pointerdown', true)
note('keydown', false)

export function focusInPlace(element: Element | null | undefined): void {
  ;(element as HTMLElement | null | undefined)?.focus({ preventScroll: byPointer })
}

/**
 * For when what had focus is gone and no control replaces it. The shell's
 * `<main>` is a tab stop already, so nothing on it changes.
 */
export function focusMain(): void {
  focusInPlace(document.querySelector('main'))
}
