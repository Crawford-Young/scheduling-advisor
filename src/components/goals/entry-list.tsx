'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { NotebookPen, Pencil, Trash2 } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { deleteMeasureEntry } from '@/server/actions/measures'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { EntryView } from '@/lib/goals/view'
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

const DELETE_ERROR = 'Could not delete the entry. Try again.'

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
 * (`updateMeasureEntry`) and deletable after a confirmation.
 */
export function EntryList({
  measure,
  today,
  entries,
  totalEntries,
}: EntryListProps): React.JSX.Element {
  const router = useRouter()
  const [editing, setEditing] = React.useState<EntryView | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [pendingDelete, setPendingDelete] = React.useState<EntryView | null>(null)
  const [deleting, startTransition] = React.useTransition()
  // Neither dialog has a Trigger, so each hands focus back to its row's button itself.
  const returnFocus = useReturnFocus()

  function openEdit(entry: EntryView): void {
    returnFocus.remember()
    setEditing(entry)
  }

  function closeEdit(): void {
    setSaving(false)
    setEditing(null)
  }

  function openDelete(entry: EntryView): void {
    returnFocus.remember()
    setPendingDelete(entry)
  }

  function handleConfirm(): void {
    // The trash buttons stay enabled while a delete runs, so focus can return to
    // them; a second confirm in that window is dropped here instead.
    if (deleting) return
    const entry = pendingDelete as EntryView
    startTransition(async () => {
      try {
        const result = await deleteMeasureEntry({ id: entry.id })
        if ('error' in result) {
          toast.error(DELETE_ERROR)
          return
        }
      } catch (error) {
        if (!noticeActionError(error)) toast.error(DELETE_ERROR)
        return
      }
      router.refresh()
    })
  }

  if (entries.length === 0) {
    return <EmptyPanel icon={NotebookPen} title="No entries yet." className="py-6" />
  }

  return (
    <div className="space-y-2">
      <ul aria-label={`${measure.name} entries`} className="divide-y rounded-lg border">
        {entries.map((entry) => (
          <li key={entry.id} className="flex items-center gap-3 px-3 py-2 text-sm tabular-nums">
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
                aria-label={`Edit ${describeEntry(entry)}`}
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
                onClick={() => openDelete(entry)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </IconTooltip>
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
          if (!saving) closeEdit()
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
              onSaved={closeEdit}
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
            <AlertDialogAction onClick={handleConfirm}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
