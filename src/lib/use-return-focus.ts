'use client'
import * as React from 'react'

export interface ReturnFocus {
  /** Call when the dialog opens: remembers the element that has focus. */
  readonly remember: () => void
  /** Pass as the dialog content's `onCloseAutoFocus`. */
  readonly onCloseAutoFocus: (event: Event) => void
  /**
   * For an opener that has to hand focus back itself (the calendar, whose
   * questions can also end without a dialog): call once the dialog has closed
   * and left the page.
   */
  readonly restore: () => void
}

/**
 * Focus return for a dialog opened from code rather than from a Radix Trigger.
 * Radix hands focus back only to its Trigger, so without one a closed dialog
 * leaves focus on the page body. `remember` stores the focused element as the
 * dialog opens; `onCloseAutoFocus` (or `restore`) refocuses it when it closes,
 * if still mounted. Either one forgets it.
 */
export function useReturnFocus(): ReturnFocus {
  const openerRef = React.useRef<HTMLElement | null>(null)

  const remember = React.useCallback((): void => {
    const active = document.activeElement
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null
  }, [])

  // Refocuses the remembered opener; true when it did.
  const refocus = React.useCallback((): boolean => {
    const opener = openerRef.current
    openerRef.current = null
    if (opener === null || !opener.isConnected) return false
    opener.focus()
    return true
  }, [])

  const onCloseAutoFocus = React.useCallback(
    (event: Event): void => {
      if (refocus()) event.preventDefault()
    },
    [refocus],
  )

  const restore = React.useCallback((): void => {
    refocus()
  }, [refocus])

  return { remember, onCloseAutoFocus, restore }
}
