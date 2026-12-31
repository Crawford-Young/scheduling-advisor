'use client'

import * as React from 'react'
import { useEffect, useRef } from 'react'
import { STICKY_BAR_BLEED_CLASS } from '@/lib/shell-padding'
import { cn } from '@/lib/utils'

// App-side shim until the library ships a sticky action bar
// (Crawford-Young/component-library#252); delete it when that lands.

/**
 * The bar's live height on `<html>`, so floating controls (the Cy fab,
 * component-library#251) can lift above it. Unset while no bar is mounted.
 */
export const STICKY_ACTION_BAR_HEIGHT_VAR = '--sticky-action-bar-height'

interface StickyActionBarProps {
  /** The group's accessible name. */
  readonly label: string
  readonly children: React.ReactNode
  readonly className?: string
}

/**
 * A full-bleed bar pinned to the bottom of the page's scroller. It cancels the
 * app's `p-4 sm:p-6` content padding sideways and its bottom padding (`md:pb-24`
 * from md) below, so at the scroll end it rests on main's bottom edge rather
 * than floating over empty padding; it must be the last thing in a page's
 * top-level container. That padding is the Cy fab's clearance and the fab
 * lifts above the bar by its height, so a page that needs the clearance above
 * the bar passes it (Settings: `md:mt-24`); the bar adds no top margin itself.
 * In a window under 18rem tall (page zoom, large text) it does not stick, and publishes no height.
 */
export function StickyActionBar({
  label,
  children,
  className,
}: StickyActionBarProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const bar = ref.current!
    const root = document.documentElement
    const publish = (): void => {
      // Unstuck (a short window), the bar covers nothing: readers get no offset.
      if (window.getComputedStyle(bar).position === 'static') {
        root.style.removeProperty(STICKY_ACTION_BAR_HEIGHT_VAR)
        return
      }
      root.style.setProperty(
        STICKY_ACTION_BAR_HEIGHT_VAR,
        `${bar.getBoundingClientRect().height}px`,
      )
    }
    publish()
    // Sticking changes with the window's height, which leaves the bar's size alone.
    window.addEventListener('resize', publish)
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(publish)
      observer.observe(bar)
    }
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', publish)
      root.style.removeProperty(STICKY_ACTION_BAR_HEIGHT_VAR)
    }
  }, [])

  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      className={cn(
        'border-border bg-background sticky bottom-0 z-20 -mx-4 border-t px-4 py-3 sm:-mx-6 sm:px-6 md:pb-[max(0.75rem,env(safe-area-inset-bottom))] [@media(height<18rem)]:static',
        STICKY_BAR_BLEED_CLASS,
        className,
      )}
    >
      {children}
    </div>
  )
}
