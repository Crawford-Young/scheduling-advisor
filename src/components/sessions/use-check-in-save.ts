'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { buildCheckInResults, type ItemDraft } from '@/lib/check-in-draft'
import type { SessionRoute } from '@/lib/schemas/session-plan'
import { saveCheckIn } from '@/server/actions/check-ins'

const GENERIC_ERROR = 'Could not save the check-in. Try again.'

/** The check-in's error, the edit it belongs to, and a counter so repeats re-announce. */
export interface CheckInError {
  readonly text: string
  /** The item at fault, when the problem is one item's. */
  readonly itemId: string | null
  readonly atEdit: number
  readonly id: number
}

interface UseCheckInSaveOptions {
  readonly eventId: string
  /** The route chosen on the page; the check-in records it. */
  readonly route: SessionRoute
  /** Index-aligned with `route.items`. */
  readonly drafts: readonly ItemDraft[]
  /**
   * Bumped on every draft edit. A save belongs to the count it was made at; an
   * error to the count when it is shown (a server error: when its answer arrives).
   */
  readonly editCount: number
  /** Called with the edit count the save was submitted at, so later edits stay unsaved. */
  readonly onSaved: (atEdit: number) => void
  /** A draft problem with one item at fault, so the view can open that item. */
  readonly onItemProblem: (itemId: string) => void
}

export interface CheckInSave {
  readonly pending: boolean
  /** The error to show; null once a later draft edit made it stale. */
  readonly error: CheckInError | null
  readonly save: () => void
  /** Drops the error (a route change: it belongs to the other route's drafts). */
  readonly clear: () => void
}

/**
 * Saving the check-in for the chosen route, and its error. Saving never calls
 * the AI. The drafts live with the session view, so a finished timer can mark
 * an item done; this owns only the save.
 */
export function useCheckInSave({
  eventId,
  route,
  drafts,
  editCount,
  onSaved,
  onItemProblem,
}: UseCheckInSaveOptions): CheckInSave {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<CheckInError | null>(null)
  // The latest edit count, read when a save's answer arrives (after the await).
  const editCountRef = useRef(editCount)
  useEffect(() => {
    editCountRef.current = editCount
  }, [editCount])

  function showError(text: string, itemId: string | null, atEdit: number): void {
    setError((current) => ({ text, itemId, atEdit, id: (current?.id ?? 0) + 1 }))
  }

  function save(): void {
    // The button uses aria-disabled, not disabled (which drops focus), so a
    // press while pending still lands here.
    if (pending) return
    const atEdit = editCount
    const built = buildCheckInResults(route.items, drafts)
    if ('error' in built) {
      showError(built.error, built.itemId ?? null, atEdit)
      if (built.itemId !== undefined) onItemProblem(built.itemId)
      return
    }
    // A server failure belongs to the draft as it is when the answer arrives, so
    // an edit made while the save ran never hides why it failed; the next edit does.
    startTransition(async () => {
      try {
        const result = await saveCheckIn({ eventId, routeId: route.id, results: built.results })
        if ('error' in result) {
          const text = typeof result.error === 'string' ? result.error : GENERIC_ERROR
          showError(text, null, editCountRef.current)
          return
        }
        setError(null)
        onSaved(atEdit)
      } catch {
        showError(GENERIC_ERROR, null, editCountRef.current)
      }
    })
  }

  return {
    pending,
    // Any draft edit after the error was raised makes it stale, so it is hidden.
    error: error !== null && error.atEdit === editCount ? error : null,
    save,
    clear: () => setError(null),
  }
}
