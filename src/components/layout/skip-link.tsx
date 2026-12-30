'use client'
import type * as React from 'react'

const TARGET_ID = 'main-content'

/**
 * The first Tab stop of a signed-in page: invisible until focused. The shell's
 * <main> is the library's and takes no props, so it is found when pressed, and
 * made focusable only until focus leaves, so a click in the page never is.
 */
export function SkipLink(): React.JSX.Element {
  function skip(event: React.MouseEvent): void {
    // No hash in the address: the browser's Back would gain an entry.
    event.preventDefault()
    const main = document.querySelector('main')
    if (main === null) return
    main.tabIndex = -1
    main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true })
    main.focus()
  }

  return (
    <a
      href={`#${TARGET_ID}`}
      onClick={skip}
      className="bg-background text-foreground ring-ring sr-only rounded-md border text-sm font-medium focus:not-sr-only focus:fixed! focus:top-2 focus:left-2 focus:z-100 focus:px-4! focus:py-2! focus:ring-2"
    >
      Skip to content
    </a>
  )
}
