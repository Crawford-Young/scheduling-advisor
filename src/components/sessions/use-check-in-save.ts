'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { buildCheckInResults, type ItemDraft, type SavedCheckIn } from '@/lib/check-in-draft'
import type { CheckInItemChange } from '@/lib/check-in-merge'
import {
  changedMeasureEntries,
  type CheckInMeasureField,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import type { SessionRoute } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { noticeThen } from '@/lib/action-error-notice'
import { mayBeStored } from '@/lib/may-be-stored'
import { CHECK_IN_SAVE_FAILED, MEASURES_SAVE_FAILED } from '@/lib/refusals'

/** Every other refusal comes before anything is written. */
const UNCLEAR: readonly unknown[] = [CHECK_IN_SAVE_FAILED, MEASURES_SAVE_FAILED]

interface ThrownAnswer {
  readonly error: string | null
}

/** A save that threw, as the answer it amounts to. */
function answerOfThrow(error: unknown): ThrownAnswer {
  return { error: mayBeStored(error) ? CHECK_IN_SAVE_FAILED : noticeThen(null)(error) }
}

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
  /** The person chose this route here, over the one last read as stored. */
  readonly routeChanged: boolean
  /** What the page shows for each item, index-aligned with `route.items`. */
  readonly drafts: readonly ItemDraft[]
  /** The items something was changed on, each with the names of its changed fields. */
  readonly changed: readonly CheckInItemChange[]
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
  /**
   * Called as a check-in goes out. What it returns is called once it is saved,
   * with the check-in as it is stored now.
   */
  readonly onSend: () => (stored: SavedCheckIn) => void
  /** A draft problem with one item at fault, so the view can open that item. */
  readonly onItemProblem: (itemId: string) => void
  /** Called with the value drafts as they were sent, once they saved. */
  readonly onMeasuresSaved: (sent: MeasureDrafts) => void
}

export interface CheckInSave {
  readonly pending: boolean
  /** A save may or may not be stored: nothing more is sent until the page is reloaded. */
  readonly unsure: boolean
  /** The error to show; null once a later draft edit made it stale. */
  readonly error: CheckInError | null
  readonly save: () => void
  /** Drops the error (a route change: it belongs to the other route's drafts). */
  readonly clear: () => void
}

/** The server's own message when it names one, else the fallback. */
export function messageOf(result: { readonly error: unknown }, fallback: string): string {
  return typeof result.error === 'string' ? result.error : fallback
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
  routeChanged,
  drafts,
  changed,
  editCount,
  routeClean,
  measures,
  onSend,
  onItemProblem,
  onMeasuresSaved,
}: UseCheckInSaveOptions): CheckInSave {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<CheckInError | null>(null)
  const [unsure, setUnsure] = useState(false)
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

  /** A call answered with an error, `measureId` naming the value at fault. */
  function endWith(
    result: { readonly error: unknown; readonly measureId?: string },
    fallback: string,
  ): void {
    if (UNCLEAR.includes(result.error)) {
      setError(null)
      setUnsure(true)
      return
    }
    showError(messageOf(result, fallback), editCountRef.current, null, result.measureId)
  }

  function save(): void {
    // The button uses aria-disabled, not disabled (which drops focus), so a
    // press while pending or unsure still lands here.
    if (pending || unsure) return
    const atEdit = editCount
    const values = changedMeasureEntries(measures.fields, measures.drafts, measures.saved)
    if ('error' in values) {
      showError(values.error, atEdit, null, values.measureId)
      return
    }
    const { entries } = values
    const sentMeasures = measures.drafts
    // Saved as it is already (a retry after the values failed): send only the values.
    const built = routeClean && entries.length > 0 ? null : buildCheckInResults(route.items, drafts)
    if (built !== null && 'error' in built) {
      showError(built.error, atEdit, built.itemId ?? null)
      if (built.itemId !== undefined) onItemProblem(built.itemId)
      return
    }
    const sending = built === null ? null : { results: built.results, onStored: onSend() }
    // A server failure belongs to the draft as it is when the answer arrives, so
    // an edit made while the save ran never hides why it failed; the next edit does.
    startTransition(async () => {
      if (sending !== null) {
        const result = await saveCheckInChanges({
          eventId,
          routeId: route.id,
          routeChanged,
          results: sending.results,
          changed,
        }).catch(answerOfThrow)
        if ('error' in result) return endWith(result, GENERIC_ERROR)
        const { savedAt, results } = result.data
        sending.onStored({ routeId: route.id, results, updatedAt: savedAt })
      }
      if (entries.length > 0) {
        const logged = await logCheckInMeasures({ eventId, entries }).catch(answerOfThrow)
        if ('error' in logged) return endWith(logged, MEASURES_ERROR)
        onMeasuresSaved(sentMeasures)
      }
      setError(null)
    })
  }

  return {
    pending,
    unsure,
    // Any draft edit after the error was raised makes it stale, so it is hidden.
    error: error !== null && error.atEdit === editCount ? error : null,
    save,
    clear: () => setError(null),
  }
}
