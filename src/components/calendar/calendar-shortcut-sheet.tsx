'use client'
import * as React from 'react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Kbd } from '@/lib/ui'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'

/** A row of the sheet: the keys (any one works) and what they do. */
interface ShortcutRow {
  readonly keys: readonly string[]
  readonly label: string
}

const ROWS: readonly ShortcutRow[] = [
  { keys: ['d'], label: 'Day view' },
  { keys: ['x'], label: '3-day view' },
  { keys: ['w'], label: 'Week view' },
  { keys: ['m'], label: 'Month view' },
  { keys: ['t'], label: 'Today' },
  { keys: ['j', 'n', '→'], label: 'Next range' },
  { keys: ['k', 'p', '←'], label: 'Previous range' },
  { keys: ['c'], label: 'New event' },
  { keys: ['/'], label: 'Search' },
  { keys: ['?'], label: 'Show these shortcuts' },
]

interface CalendarShortcutSheetProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** The sheet has no trigger, so its opener says where focus goes back to. */
  readonly onCloseAutoFocus: (event: Event) => void
}

/** The `?` sheet listing the calendar's keyboard shortcuts (cybond-specs#18, Q7a). */
export function CalendarShortcutSheet({
  open,
  onOpenChange,
  onCloseAutoFocus,
}: CalendarShortcutSheetProps): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>On the calendar, when no field has focus.</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-6 gap-y-2 text-sm">
          {ROWS.map((row) => (
            <React.Fragment key={row.label}>
              <dt className="flex gap-1">
                {row.keys.map((key) => (
                  <Kbd key={key}>{key}</Kbd>
                ))}
              </dt>
              <dd>{row.label}</dd>
            </React.Fragment>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}
