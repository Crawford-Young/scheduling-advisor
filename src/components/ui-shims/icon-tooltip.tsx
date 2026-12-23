'use client'

import * as React from 'react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/lib/ui'

interface IconTooltipProps {
  /** A short form of the button's accessible name (e.g. "Edit"). */
  readonly label: string
  /**
   * One button, or a menu/popover trigger (`asChild`) around one: IconTooltip goes OUTSIDE
   * the trigger. The button keeps its own `aria-label`.
   */
  readonly children: React.ReactElement
  /** True while the button already shows the label as text, so a tooltip would repeat it. */
  readonly isRedundant?: () => boolean
}

// A focus put back by script (a closing menu or dialog) after a pointer action is not
// focus-visible, and opens nothing.
function keepClosedUnlessFocusVisible(event: React.FocusEvent<HTMLElement>): void {
  if (!event.target.matches(':focus-visible')) event.preventDefault()
}

// Portalled content still bubbles React clicks to its React parents, e.g. a clickable table row.
function stopClick(event: React.MouseEvent): void {
  event.stopPropagation()
}

/**
 * Names an icon-only button on hover and keyboard focus. Around a menu or popover trigger it
 * stays closed while that menu is open. The trigger's `data-state` is whichever of the two wins,
 * so no style may depend on it (use `aria-expanded`).
 */
export function IconTooltip({ label, children, isRedundant }: IconTooltipProps): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  function onOpenChange(next: boolean): void {
    const menuOpen = triggerRef.current?.getAttribute('aria-expanded') === 'true'
    setOpen(next && !menuOpen && isRedundant?.() !== true)
  }

  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild ref={triggerRef} onFocus={keepClosedUnlessFocusVisible}>
          {children}
        </TooltipTrigger>
        <TooltipContent onClick={stopClick}>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
