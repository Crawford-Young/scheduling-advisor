'use client'
import { HeldButton } from '@/components/common/held-button'
import { focusInPlace } from '@/lib/focus-in-place'
import * as React from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  Button,
  DatePicker,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EVENT_COLORS,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
  type CalendarEvent,
  type EventSelectionContext,
  type LockedChangeContext,
} from '@/lib/ui'
import type { FixedConfirmContext } from '@/components/calendar/fixed-confirm'
import type { OwnDays } from '@/components/calendar/own-days'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { localDayDiff, shiftEventDays } from '@/lib/calendar-shift'
import { VISIBILITY_OPTIONS } from '@/lib/visibility-options'
import type { SharedEventPatch } from '@/lib/schemas/event-bulk'
import type { Visibility } from '@/lib/schemas/visibility'
import { deleteEvents, editEvents, moveEvents } from '@/server/actions/event-bulk'
import {
  saveMovesOnCurrentTime,
  timeRefusalOf,
  type SentMove,
  type TimeRefusal,
} from '@/components/forms/save-on-current-time'
import { NOTHING_MOVED } from '@/lib/time-changed'
import { NOT_FOUND, bulkGoneText, movesGoneText } from '@/lib/refusals'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { noticeActionError } from '@/lib/action-error-notice'

export interface SelectionToolbarProps {
  /** The library's selection slot context; only `selectedEvents` and `clear` are used. */
  readonly ctx: EventSelectionContext
  /** The page's fixed-event question (`useFixedConfirm().confirm`). */
  readonly confirmFixed: (ctx: FixedConfirmContext) => Promise<boolean>
  /** Runs after every server call, success or error: the page's refreshAndResync. */
  readonly onChanged: () => void
  /** Names the stored time behind the one a chip shows, for a move. */
  readonly ownDays: Pick<OwnDays<CalendarEvent>, 'moving'>
  /** Runs when a delete succeeds, before the selection clears. */
  readonly onDeleted: (count: number) => void
}

interface BulkOk {
  readonly data: unknown
}

interface BulkFailure {
  readonly error: unknown
}

type BulkResult = BulkOk | BulkFailure

interface FixedGate {
  readonly allowFixed?: true
}

const KEEP = 'keep'
const DEFAULT_COLOR = 'default'
const FIXED_ON = 'fixed'
const FIXED_OFF = 'flexible'
// Phone-sized hit area (44px) on every control.
const CONTROL_CLASS = 'h-11 min-w-11'

function plural(count: number): string {
  return `${count} ${count === 1 ? 'event' : 'events'}`
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

function earliestStart(events: readonly CalendarEvent[]): Date {
  return new Date(Math.min(...events.map((e) => new Date(e.start).getTime())))
}

function toPatch(color: string, visibility: string, fixed: string): SharedEventPatch {
  return {
    ...(color !== KEEP ? { color: color === DEFAULT_COLOR ? null : color } : {}),
    ...(visibility !== KEEP ? { visibility: visibility as Visibility } : {}),
    ...(fixed !== KEEP ? { fixed: fixed === FIXED_ON } : {}),
  }
}

interface KeepSelectProps {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly onValueChange: (value: string) => void
  readonly options: readonly { readonly value: string; readonly label: string }[]
}

function KeepSelect({
  id,
  label,
  value,
  onValueChange,
  options,
}: KeepSelectProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger id={id} className="h-11">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={KEEP}>Keep</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

const COLOR_OPTIONS = EVENT_COLORS.map((c) => ({ value: c, label: capitalize(c) }))
const FIXED_OPTIONS = [
  { value: FIXED_ON, label: 'Fixed' },
  { value: FIXED_OFF, label: 'Not fixed' },
]

/**
 * The calendar's multi-select toolbar (cybond-specs#19), rendered in the
 * library's `selectionToolbar` slot (its `role="toolbar"` "Selected events").
 * Every action is ONE bulk server call (never the library's per-event fan-out,
 * which would reach the page's single-event dialogs). A selection holding a
 * locked event (the library's own flag) asks the fixed question first, naming
 * the whole selection, and sends `allowFixed`; declining changes nothing. One
 * call runs at a time. resyncToken interaction: nothing here is applied
 * optimistically; `onChanged` (refreshAndResync) re-seeds the grid from the
 * fresh rows, and a success also clears the selection.
 */
export function SelectionToolbar({
  ctx,
  confirmFixed,
  onChanged,
  ownDays,
  onDeleted,
}: SelectionToolbarProps): React.JSX.Element {
  const selected = ctx.selectedEvents
  const ids = selected.map((e) => e.id)
  // The library's own `locked` (its copy, flipped at once by the chip), not
  // the stored rows, which lag until the refresh lands.
  const fixedSelected = selected.filter((e) => e.locked === true)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  const deleteRef = React.useRef<HTMLButtonElement>(null)
  const editRef = React.useRef<HTMLButtonElement>(null)
  const [editOpen, setEditOpen] = React.useState(false)
  const [color, setColor] = React.useState(KEEP)
  const [visibility, setVisibility] = React.useState(KEEP)
  const [fixed, setFixed] = React.useState(KEEP)
  // One bulk call at a time: the ref stops a second call in the same tick,
  // the state disables the actions until the call settles.
  const inFlightRef = React.useRef(false)
  const [pending, setPending] = React.useState(false)
  const idBase = React.useId()

  // null = the person declined the fixed question; otherwise the allowFixed spread.
  // `total`: the action covers the whole selection, so a mixed one says so.
  async function fixedGate(action: LockedChangeContext['action']): Promise<FixedGate | null> {
    if (fixedSelected.length === 0) return {}
    const ok = await confirmFixed({ action, events: fixedSelected, total: selected.length })
    return ok ? { allowFixed: true } : null
  }

  // Runs one bulk call: an error result or a thrown call (network, server
  // crash) toasts; success clears the selection; either way the grid resyncs.
  // A move refused for a time changed elsewhere says that instead of `failure`,
  // a call naming an event that has gone says `gone`, and one refused for a
  // fixed event says so.
  async function run(
    call: () => Promise<BulkResult | TimeRefusal>,
    failure: string,
    gone: string,
    onSuccess?: () => void,
  ): Promise<void> {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setPending(true)
    try {
      const result = await call()
      if (timeRefusalOf(result) !== null) toast.error(NOTHING_MOVED)
      else if (!('error' in result)) {
        onSuccess?.()
        ctx.clear()
      } else if (result.error === NOT_FOUND) toast.error(gone)
      else toast.error(result.error === FIXED_EVENT_ERROR ? FIXED_EVENT_ERROR : failure)
    } catch (error) {
      if (!noticeActionError(error)) toast.error(failure)
    } finally {
      inFlightRef.current = false
      setPending(false)
      onChanged()
    }
  }

  async function moveTo(date: Date | undefined): Promise<void> {
    if (date === undefined) return
    const days = localDayDiff(earliestStart(selected), date)
    if (days === 0) return
    const gate = await fixedGate('move')
    if (gate === null) return
    const moves = selected.map((e) => {
      // The time its chip shows, which the write holds the row to.
      const opening = {
        startAt: new Date(e.start).toISOString(),
        endAt: new Date(e.end).toISOString(),
        allDay: e.allDay === true,
      }
      return { id: e.id, ...shiftEventDays(opening, days), opening }
    })
    const send = (sent: readonly SentMove[]): Promise<BulkResult> =>
      moveEvents({ moves: sent, ...gate })
    await run(
      () => saveMovesOnCurrentTime({ moves, send: ownDays.moving(send) }),
      'Could not move events — calendar restored',
      movesGoneText(moves.length),
    )
  }

  async function remove(): Promise<void> {
    const gate = await fixedGate('delete')
    if (gate === null) return
    await run(
      () => deleteEvents({ ids, ...gate }),
      'Could not delete events — calendar restored',
      bulkGoneText('deleted', ids.length),
      () => onDeleted(ids.length),
    )
  }

  function askDelete(): void {
    // A fixed event's own question is the only one asked.
    if (fixedSelected.length > 0) void remove()
    else setDeleteOpen(true)
  }

  async function saveEdit(): Promise<void> {
    setEditOpen(false)
    const patch = toPatch(color, visibility, fixed)
    const gate = await fixedGate('edit')
    if (gate === null) return
    await run(
      () => editEvents({ ids, patch, ...gate }),
      'Could not edit events — calendar restored',
      bulkGoneText('changed', ids.length),
    )
  }

  function openEdit(): void {
    setColor(KEEP)
    setVisibility(KEEP)
    setFixed(KEEP)
    setEditOpen(true)
  }

  const unchanged = color === KEEP && visibility === KEEP && fixed === KEEP

  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="text-sm font-medium" aria-live="polite">{`${selected.length} selected`}</p>
      <DatePicker
        onValueChange={(date) => void moveTo(date)}
        renderTrigger={() => (
          <Button type="button" variant="outline" className={CONTROL_CLASS} disabled={pending}>
            Move to…
          </Button>
        )}
      />
      {/* Held, not disabled, while saving: focus stays here after a question. */}
      <HeldButton
        ref={editRef}
        type="button"
        variant="outline"
        className={CONTROL_CLASS}
        busy={pending}
        onClick={openEdit}
      >
        Edit…
      </HeldButton>
      <HeldButton
        ref={deleteRef}
        type="button"
        variant="outline"
        className={CONTROL_CLASS}
        busy={pending}
        onClick={askDelete}
      >
        Delete
      </HeldButton>
      <Button type="button" variant="ghost" className={CONTROL_CLASS} onClick={ctx.clear}>
        Clear
      </Button>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent
          className={DIALOG_GUTTER_CLASS}
          // No Trigger, so Radix has nowhere to send focus back to.
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            focusInPlace(deleteRef.current)
          }}
          // Escape closes this dialog only, never the calendar's selection.
          onEscapeKeyDown={(e) => {
            e.preventDefault()
            setDeleteOpen(false)
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete ${plural(selected.length)}?`}</AlertDialogTitle>
            <AlertDialogDescription>This removes them from your calendar.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={CONTROL_CLASS}>Cancel</AlertDialogCancel>
            <AlertDialogAction className={CONTROL_CLASS} onClick={() => void remove()}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent
          className={DIALOG_GUTTER_CLASS}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            focusInPlace(editRef.current)
          }}
          onEscapeKeyDown={(e) => {
            e.preventDefault()
            setEditOpen(false)
          }}
        >
          <DialogHeader>
            <DialogTitle>{`Edit ${plural(selected.length)}`}</DialogTitle>
            <DialogDescription>Fields left on Keep stay as they are.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <KeepSelect
              id={`${idBase}-color`}
              label="Color"
              value={color}
              onValueChange={setColor}
              options={COLOR_OPTIONS}
            />
            <KeepSelect
              id={`${idBase}-visibility`}
              label="Visibility"
              value={visibility}
              onValueChange={setVisibility}
              options={VISIBILITY_OPTIONS}
            />
            <KeepSelect
              id={`${idBase}-fixed`}
              label="Fixed"
              value={fixed}
              onValueChange={setFixed}
              options={FIXED_OPTIONS}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={CONTROL_CLASS}
              onClick={() => setEditOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              className={CONTROL_CLASS}
              disabled={unchanged}
              onClick={() => void saveEdit()}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
