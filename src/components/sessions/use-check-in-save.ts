'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { buildCheckInResults, type ItemDraft } from '@/lib/check-in-draft'
import {
  changedMeasureEntries,
  type CheckInMeasureField,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import type { SessionRoute } from '@/lib/schemas/session-plan'
import { saveCheckIn } from '@/server/actions/check-ins'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { noticeThen } from '@/lib/action-error-notice'

const GENERIC_ERROR = 'Could not save the check-in. Try again.'
const MEASURES_ERROR = 'Checked in, but the goal values did not save. Try again.'

/** The check-in's error, the edit it belongs to, and a counter so repeats re-announce. */
export interface CheckInError {
  readonly text: string
  /** The item at fault, when the problem is one item's. */
  readonly itemId: string | null
  /** The goal measure at fault, when the problem is one value's. */
  readonly measureId: string | null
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
  /** The saved check-in already holds this route's drafts. */
  readonly routeClean: boolean
  /** The goal values the check-in asks for: their fields, edits and last-saved drafts. */
  readonly measures: {
    readonly fields: readonly CheckInMeasureField[]
    readonly drafts: MeasureDrafts
    readonly saved: MeasureDrafts
  }
  /** Called with the edit count the save was submitted at, so later edits stay unsaved. */
  readonly onSaved: (atEdit: number) => void
  /** A draft problem with one item at fault, so the view can open that item. */
  readonly onItemProblem: (itemId: string) => void
  /** Called with the value drafts as they were sent, once they saved. */
  readonly onMeasuresSaved: (sent: MeasureDrafts) => void
}

export interface CheckInSave {
  readonly pending: boolean
  /** The error to show; null once a later draft edit made it stale. */
  readonly error: CheckInError | null
  readonly save: () => void
  /** Drops the error (a route change: it belongs to the other route's drafts). */
  readonly clear: () => void
}

/** The server's own message when it names one, else the fallback. */
export function messageOf(result: { readonly error: unknown } | null, fallback: string): string {
  return typeof result?.error === 'string' ? result.error : fallback
}

/** The measure a values refusal names, so its field is marked. */
function measureIdOf(result: { readonly measureId?: string } | null): string | null {
  return result?.measureId ?? null
}

/**
 * Saving the check-in for the chosen route, then its goal values, and the
 * error. Saving never calls the AI. The values are a separate write after the
 * check-in (they need its row); when the check-in is already saved as it is,
 * only the values are sent, so a retry resends only what failed. The drafts
 * live with the session view, so a finished timer can mark an item done; this
 * owns only the save.
 */
export function useCheckInSave({
  eventId,
  route,
  drafts,
  editCount,
  routeClean,
  measures,
  onSaved,
  onItemProblem,
  onMeasuresSaved,
}: UseCheckInSaveOptions): CheckInSave {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<CheckInError | null>(null)
  // The latest edit count, read when a save's answer arrives (after the await).
  const editCountRef = useRef(editCount)
  useEffect(() => {
    editCountRef.current = editCount
  }, [editCount])

  function showError(
    text: string,
    atEdit: number,
    itemId: string | null = null,
    measureId: string | null = null,
  ): void {
    setError((current) => ({ text, itemId, measureId, atEdit, id: (current?.id ?? 0) + 1 }))
  }

  function save(): void {
    // The button uses aria-disabled, not disabled (which drops focus), so a
    // press while pending still lands here.
    if (pending) return
    const atEdit = editCount
    const changed = changedMeasureEntries(measures.fields, measures.drafts, measures.saved)
    if ('error' in changed) {
      showError(changed.error, atEdit, null, changed.measureId)
      return
    }
    const { entries } = changed
    const sentMeasures = measures.drafts
    // Saved as it is already (a retry after the values failed): send only the values.
    const built = routeClean && entries.length > 0 ? null : buildCheckInResults(route.items, drafts)
    if (built !== null && 'error' in built) {
      showError(built.error, atEdit, built.itemId ?? null)
      if (built.itemId !== undefined) onItemProblem(built.itemId)
      return
    }
    // A server failure belongs to the draft as it is when the answer arrives, so
    // an edit made while the save ran never hides why it failed; the next edit does.
    // A thrown action (network) reads as a failed save, never a crash.
    startTransition(async () => {
      if (built !== null) {
        const result = await saveCheckIn({
          eventId,
          routeId: route.id,
          results: built.results,
        }).catch(noticeThen(null))
        if (result === null || 'error' in result) {
          showError(messageOf(result, GENERIC_ERROR), editCountRef.current)
          return
        }
        onSaved(atEdit)
      }
      if (entries.length > 0) {
        const logged = await logCheckInMeasures({ eventId, entries }).catch(noticeThen(null))
        if (logged === null || 'error' in logged) {
          showError(
            messageOf(logged, MEASURES_ERROR),
            editCountRef.current,
            null,
            measureIdOf(logged),
          )
          return
        }
        onMeasuresSaved(sentMeasures)
      }
      setError(null)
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
