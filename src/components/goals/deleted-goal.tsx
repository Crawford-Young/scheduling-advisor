'use client'
import * as React from 'react'
import { focusFell } from '@/components/events/focus-fell'

// Set by the delete on a goal's page, read by the goals page it goes to.
let deleted = false

export function noteGoalDeleted(): void {
  deleted = true
}

/**
 * On the goals page: after a goal was deleted, moves focus to "New goal" (the
 * deleted page took the focused button with it) and says the goal is gone.
 */
export function DeletedGoalNotice(): React.JSX.Element {
  const ref = React.useRef<HTMLParagraphElement>(null)

  React.useEffect(() => {
    if (!deleted) return
    deleted = false
    if (focusFell()) document.querySelector<HTMLElement>('[data-new-goal]')?.focus()
    const region = ref.current!
    // A frame later, so the region is on the page before its text is.
    requestAnimationFrame(() => {
      region.textContent = 'Goal deleted.'
    })
  }, [])

  return <p ref={ref} role="status" className="sr-only" />
}
