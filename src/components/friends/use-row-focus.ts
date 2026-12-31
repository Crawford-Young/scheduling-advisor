'use client'
import * as React from 'react'
import { useAnnouncement } from '@/components/common/use-announcement'
import { focusFell } from '@/components/events/focus-fell'

// Set on the first control of each row: where focus goes when a neighbor leaves.
const ROW_CONTROL = '[data-row-control]'

interface LeavingRow {
  readonly id: string
  readonly index: number
}

interface RowFocus {
  readonly listRef: React.RefObject<HTMLDivElement | null>
  /** For the list's live region, which must be mounted before this has text. */
  readonly announcement: React.JSX.Element | null
  /** Call on a row's press: what the last one said goes. */
  readonly pressed: () => void
  /**
   * Call when a row is about to go, or may be. No `announcement` when the
   * action got no answer.
   */
  readonly leaving: (id: string, announcement?: string) => void
}

/**
 * For a list whose rows leave after an action: once the row is gone and focus
 * went with it, focus moves to the next row, else the previous one, else
 * `onEmptied`.
 */
export function useRowFocus(ids: readonly string[], onEmptied?: () => void): RowFocus {
  const listRef = React.useRef<HTMLDivElement>(null)
  const leavingRef = React.useRef<LeavingRow | null>(null)
  const { announcement, announce } = useAnnouncement()

  React.useEffect(() => {
    const gone = leavingRef.current
    if (gone === null || ids.includes(gone.id)) return
    leavingRef.current = null
    if (!focusFell()) return
    const controls = listRef.current!.querySelectorAll<HTMLElement>(ROW_CONTROL)
    if (controls.length === 0) onEmptied?.()
    else controls[Math.min(gone.index, controls.length - 1)]!.focus()
  })

  function pressed(): void {
    announce('')
  }

  function leaving(id: string, message?: string): void {
    leavingRef.current = { id, index: ids.indexOf(id) }
    if (message !== undefined) announce(message)
  }

  return { listRef, announcement, pressed, leaving }
}
