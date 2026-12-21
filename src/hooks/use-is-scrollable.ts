'use client'

import { useCallback, useState } from 'react'

/**
 * `[ref, scrollable]`: attach `ref` to the scroll container; `scrollable` is
 * true while its content is taller than its box.
 */
type UseIsScrollableResult = readonly [
  ref: (element: HTMLElement | null) => void,
  scrollable: boolean,
]

/**
 * Whether an element actually scrolls vertically, re-measured when the element
 * or any of its children changes size. A scroll container needs a tab stop for
 * the keyboard only while it scrolls; a box that fits all its content has
 * nothing to reach, and an extra stop is noise.
 */
export function useIsScrollable(): UseIsScrollableResult {
  const [scrollable, setScrollable] = useState(false)
  const ref = useCallback((element: HTMLElement | null): (() => void) | void => {
    if (element === null) return
    const measure = (): void => setScrollable(element.scrollHeight > element.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    for (const child of element.children) observer.observe(child)
    return () => observer.disconnect()
  }, [])
  return [ref, scrollable]
}
