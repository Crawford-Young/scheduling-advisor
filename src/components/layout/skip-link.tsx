'use client'
import type * as React from 'react'

const TARGET_ID = 'main-content'

/**
 * The first Tab stop of a signed-in page: invisible until focused. The shell's
 * <main> is the library's and takes no id, so it is found when pressed; it is
 * already focusable, for keyboard scrolling. The address it points at is the
 * layout's wrapper inside main, for a press made before the page hydrates.
 */
export function SkipLink(): React.JSX.Element {
  function skip(event: React.MouseEvent): void {
    // No hash in the address: the browser's Back would gain an entry.
    event.preventDefault()
    document.querySelector('main')?.focus()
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
