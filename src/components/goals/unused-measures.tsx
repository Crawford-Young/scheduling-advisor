'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Trash2 } from 'lucide-react'
import { deleteMeasure } from '@/server/actions/measures'
import { noticeActionError } from '@/lib/action-error-notice'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { actionErrorText } from '@/lib/goals/builder'
import { useReturnFocus } from '@/lib/use-return-focus'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  toast,
} from '@/lib/ui'

const DELETE_ERROR = 'Could not delete the measure. Try again.'
/** `data-focus-key` of the line shown once the last row is gone; the rows use their ids. */
const EMPTY_KEY = 'empty'

interface UnusedMeasure {
  readonly id: string
  readonly name: string
}

/** The row last confirmed for deletion, and where it stood in the list. */
interface LeavingRow {
  readonly id: string
  readonly index: number
}

interface UnusedMeasuresProps {
  /** Measures no goal and no entry refers to; none renders nothing, until a delete emptied it. */
  readonly measures: readonly UnusedMeasure[]
}

/**
 * The owner's measures that nothing uses, each deletable after a confirmation
 * (`deleteMeasure`). The server checks again: one put to use since the page
 * was read is refused, and the refresh takes it off the list. When a row leaves
 * with focus on its button, focus moves to the next row, else the previous one,
 * else the line that says none are left.
 */
export function UnusedMeasures({ measures }: UnusedMeasuresProps): React.JSX.Element | null {
  const router = useRouter()
  const [pendingDelete, setPendingDelete] = React.useState<UnusedMeasure | null>(null)
  const [status, setStatus] = React.useState('')
  // True from the first confirmed delete, so the emptied section stays to hold focus.
  const [confirmed, setConfirmed] = React.useState(false)
  // Sent and not failed: a second confirm of one of these sends nothing.
  const sentIds = React.useRef(new Set<string>())
  const leaving = React.useRef<LeavingRow | null>(null)
  const sectionRef = React.useRef<HTMLElement>(null)
  // The dialog has no Trigger, so it hands focus back to its row's button itself.
  const returnFocus = useReturnFocus()

  function openDelete(measure: UnusedMeasure): void {
    returnFocus.remember()
    setPendingDelete(measure)
  }

  // Lands focus once the confirmed row is gone. Focus that is elsewhere on the page is left alone.
  const landFocus = React.useCallback((): void => {
    const row = leaving.current
    if (row === null || measures.some((measure) => measure.id === row.id)) return
    const active = document.activeElement
    // A dialog still open: its close lands focus instead.
    if (active?.closest('[role="alertdialog"]')) return
    leaving.current = null
    if (active !== document.body) return
    const next = measures[Math.min(row.index, measures.length - 1)]
    sectionRef.current
      ?.querySelector<HTMLElement>(`[data-focus-key="${next?.id ?? EMPTY_KEY}"]`)
      ?.focus()
  }, [measures])

  React.useEffect(landFocus, [landFocus])

  function handleCloseAutoFocus(event: Event): void {
    returnFocus.onCloseAutoFocus(event)
    // The row can be gone before the dialog has closed: its button takes no focus then.
    landFocus()
  }

  async function remove(measure: UnusedMeasure): Promise<void> {
    if (sentIds.current.has(measure.id)) return
    sentIds.current.add(measure.id)
    leaving.current = { id: measure.id, index: measures.indexOf(measure) }
    setConfirmed(true)
    setStatus('')
    try {
      const result = await deleteMeasure({ id: measure.id })
      if ('error' in result) {
        sentIds.current.delete(measure.id)
        toast.error(actionErrorText(result.error, DELETE_ERROR))
      } else {
        setStatus(`Deleted ${measure.name}`)
      }
    } catch (error) {
      sentIds.current.delete(measure.id)
      if (!noticeActionError(error)) toast.error(DELETE_ERROR)
      return
    }
    React.startTransition(() => router.refresh())
  }

  if (measures.length === 0 && !confirmed) return null

  return (
    <section ref={sectionRef} aria-labelledby="unused-measures" className="space-y-2">
      <h2 id="unused-measures" className="text-base font-semibold">
        Unused measures
      </h2>
      {measures.length === 0 ? (
        <p
          data-focus-key={EMPTY_KEY}
          tabIndex={-1}
          className="text-muted-foreground text-sm outline-none"
        >
          No unused measures left.
        </p>
      ) : (
        <>
          <p className="text-muted-foreground text-sm">
            No goal uses these and they have no entries, so you can delete them.
          </p>
          <ul aria-labelledby="unused-measures" className="divide-y rounded-lg border">
            {measures.map((measure) => (
              <li key={measure.id} className="flex items-center gap-3 px-4 py-1 text-sm">
                <span className="min-w-0 flex-1 break-words">{measure.name}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  data-focus-key={measure.id}
                  className="size-11"
                  aria-label={`Delete ${measure.name}`}
                  onClick={() => openDelete(measure)}
                >
                  <Trash2 aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      <p role="status" className="sr-only">
        {status}
      </p>
      <AlertDialog
        open={pendingDelete !== null}
        // No trigger: the row buttons open it, so any change is a close.
        onOpenChange={() => setPendingDelete(null)}
      >
        <AlertDialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={handleCloseAutoFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this measure?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete !== null &&
                `“${pendingDelete.name}” leaves your list of measures. You can add it again with a goal.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void remove(pendingDelete as UnusedMeasure)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
