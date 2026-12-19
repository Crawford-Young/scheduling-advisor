'use client'
import * as React from 'react'

export interface ReturnFocus {
  /** Call when the dialog opens: remembers the element that has focus. */
  readonly remember: () => void
  /** Pass as the dialog content's `onCloseAutoFocus`. */
  readonly onCloseAutoFocus: (event: Event) => void
}

/**
 * Focus return for a dialog opened from code rather than from a Radix Trigger.
 * Radix hands focus back only to its Trigger, so without one a closed dialog
 * leaves focus on the page body. `remember` stores the focused element as the
 * dialog opens; `onCloseAutoFocus` refocuses it when it closes, if still mounted.
 */
export function useReturnFocus(): ReturnFocus {
  const openerRef = React.useRef<HTMLElement | null>(null)

  const remember = React.useCallback((): void => {
    const active = document.activeElement
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null
  }, [])

  const onCloseAutoFocus = React.useCallback((event: Event): void => {
    const opener = openerRef.current
    openerRef.current = null
    if (opener === null || !opener.isConnected) return
    event.preventDefault()
    opener.focus()
  }, [])

  return { remember, onCloseAutoFocus }
}
