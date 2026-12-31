'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { NotebookPen, Pencil, Trash2 } from 'lucide-react'
import { focusInPlace } from '@/lib/focus-in-place'
import { EmptyPanel } from '@/components/common/empty-panel'
import { deleteMeasureEntry } from '@/server/actions/measures'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { EntryView } from '@/lib/goals/view'
import { useReturnFocus } from '@/lib/use-return-focus'
import { useRowFocus } from '@/components/friends/use-row-focus'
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  toast,
} from '@/lib/ui'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { MeasureLogForm, type LoggedMeasure } from './measure-log-form'
import { noticeActionError } from '@/lib/action-error-notice'
import { mayBeStored } from '@/lib/may-be-stored'
import { ENTRY_DELETE_FAILED, ENTRY_GONE } from '@/lib/schemas/goals'
import { UnsureDelete } from './unsure-log'

const DELETE_ERROR = 'Could not delete the entry. Try again.'
/** An entry's buttons once its delete may or may not be done: reachable and named, sending nothing. */
const UNSURE_ROW_CLASS = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50'

interface EntryListProps {
  readonly measure: LoggedMeasure
  /** The viewer's local date from the server, for the edit form's date bounds. */
  readonly today: string
  /** Newest first. */
  readonly entries: readonly EntryView[]
  readonly totalEntries: number
}

function describeEntry(entry: EntryView): string {
  return `${entry.amount} on ${entry.dateLabel}`
}

/**
 * A measure's logged values, newest first, each editable in a dialog
 * (`saveMeasureEntryChanges`) and deletable after a confirmation.
 */
export function EntryList({
  measure,
  today,
  entries,
  totalEntries,
}: EntryListProps): React.JSX.Element {
  const router = useRouter()
  const [editing, setEditing] = React.useState<EntryView | null>(null)
  /** Entries whose last save may or may not be stored: they say so until a reload. */
  const [unsure, setUnsure] = React.useState<readonly string[]>([])
  /** Entries whose delete may or may not be done: their rows say so until a reload. */
  const [unsureDeletes, setUnsureDeletes] = React.useState<readonly string[]>([])
  const [saving, setSaving] = React.useState(false)
  const [pendingDelete, setPendingDelete] = React.useState<EntryView | null>(null)
  /** Entries whose delete is out. */
  const deleting = React.useRef(new Set<string>())
  // Neither dialog has a Trigger, so each hands focus back to its row's button itself.
  const returnFocus = useReturnFocus()
  const emptyRef = React.useRef<HTMLDivElement>(null)
  const { listRef, announcement, leaving } = useRowFocus(
    entries.map(({ id }) => id),
    () => focusInPlace(emptyRef.current),
  )

  function openEdit(entry: EntryView): void {
    if (unsureDeletes.includes(entry.id)) return
    returnFocus.remember()
    setEditing(entry)
  }

  /** Closes the dialog of this entry, never one opened since. */
  function closeEdit(id: string): void {
    setEditing((current) => (current?.id === id ? null : current))
  }

  function openDelete(entry: EntryView): void {
    if (unsureDeletes.includes(entry.id)) return
    returnFocus.remember()
    setPendingDelete(entry)
  }

  /** Marks the row, and closes a dialog of it opened while the delete was out. */
  function markUnsureDelete(id: string): void {
    setUnsureDeletes((ids) => [...ids, id])
    setPendingDelete((current) => (current?.id === id ? null : current))
    closeEdit(id)
  }

  async function handleConfirm(): Promise<void> {
    const { id } = pendingDelete as EntryView
    // The trash buttons stay enabled while a delete is out, so focus can return to
    // them. The same entry confirmed again is already on its way; another is sent.
    if (deleting.current.has(id)) return
    deleting.current.add(id)
    try {
      const result = await deleteMeasureEntry({ id })
      // Gone already is what was asked: the read below takes the row off.
      if (!('error' in result) || result.error === ENTRY_GONE) {
        leaving(id, 'Entry deleted.')
        router.refresh()
      } else if (result.error === ENTRY_DELETE_FAILED) markUnsureDelete(id)
      else toast.error(DELETE_ERROR)
    } catch (error) {
      noticeActionError(error)
      if (mayBeStored(error)) markUnsureDelete(id)
    }
    deleting.current.delete(id)
  }

  const log = (
    <div className="space-y-2">
      <ul aria-label={`${measure.name} entries`} className="divide-y rounded-lg border">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm tabular-nums"
          >
            <div className="min-w-0 flex-1">
              <p className="font-mono">
                <span className="font-medium">{entry.amount}</span>
                <span className="text-muted-foreground">{` · ${entry.dateLabel}`}</span>
              </p>
              {entry.note !== null && (
                <p className="text-muted-foreground truncate">{entry.note}</p>
              )}
            </div>
            <IconTooltip label="Edit">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-row-control=""
                aria-label={`Edit ${describeEntry(entry)}`}
                aria-disabled={unsureDeletes.includes(entry.id)}
                className={UNSURE_ROW_CLASS}
                onClick={() => openEdit(entry)}
              >
                <Pencil aria-hidden="true" />
              </Button>
            </IconTooltip>
            <IconTooltip label="Delete">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Delete ${describeEntry(entry)}`}
                aria-disabled={unsureDeletes.includes(entry.id)}
                className={UNSURE_ROW_CLASS}
                onClick={() => openDelete(entry)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </IconTooltip>
            {unsureDeletes.includes(entry.id) && <UnsureDelete />}
          </li>
        ))}
      </ul>
      {totalEntries > entries.length && (
        <p className="text-muted-foreground text-sm">
          {`Showing the newest ${entries.length} of ${totalEntries} entries.`}
        </p>
      )}
      <Dialog
        open={editing !== null}
        // No trigger: the edit buttons open it, so any change is a close. A save in
        // flight holds it open, so a late refusal still has a form to show in.
        onOpenChange={() => {
          if (!saving) setEditing(null)
        }}
      >
        <DialogContent
          className={DIALOG_GUTTER_CLASS}
          onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        >
          <DialogHeader>
            <DialogTitle>Edit entry</DialogTitle>
            <DialogDescription>
              {editing !== null && `${measure.name}: ${describeEntry(editing)}`}
            </DialogDescription>
          </DialogHeader>
          {editing !== null && (
            <MeasureLogForm
              key={editing.id}
              measure={measure}
              today={today}
              entry={editing}
              onSaved={() => closeEdit(editing.id)}
              unsure={unsure.includes(editing.id)}
              onUnsure={() => setUnsure((ids) => [...ids, editing.id])}
              onPendingChange={setSaving}
            />
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={pendingDelete !== null}
        // No trigger: the trash buttons open it, so any change is a close.
        onOpenChange={() => setPendingDelete(null)}
      >
        <AlertDialogContent
          className={DIALOG_GUTTER_CLASS}
          onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this entry?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete !== null &&
                `${describeEntry(pendingDelete)} leaves the log and every target re-reads without it.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirm()}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )

  // One root for both states, so the live region outlives the last entry's delete.
  return (
    <div ref={listRef}>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {entries.length === 0 ? (
        // Focusable from script only: where focus goes when a delete empties the log.
        <div ref={emptyRef} tabIndex={-1} className="outline-none">
          <EmptyPanel icon={NotebookPen} title="No entries yet." className="py-6" />
        </div>
      ) : (
        log
      )}
    </div>
  )
}
