'use client'

import * as React from 'react'
import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { Check, CircleCheck } from 'lucide-react'
import { Button, Card, Input, Label, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { buildCheckInResults, checkInFieldGroup, type ItemDraft } from '@/lib/check-in-draft'
import {
  MAX_NOTE_LENGTH,
  MAX_WEIGHT_LENGTH,
  checkInStatusSchema,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import { saveCheckIn } from '@/server/actions/check-ins'

const ICON_CLASS = 'size-4'
const GENERIC_ERROR = 'Could not save the check-in. Try again.'

const STATUS_OPTIONS = [
  { value: 'done', label: 'Done' },
  { value: 'partial', label: 'Partly' },
  { value: 'skipped', label: 'Skipped' },
] as const

interface CheckInSectionProps {
  readonly eventId: string
  /** The route chosen on the page; the check-in records it. */
  readonly route: SessionRoute
  /** Index-aligned with `route.items`. */
  readonly drafts: readonly ItemDraft[]
  /** True while the drafts match the saved check-in. */
  readonly saved: boolean
  /**
   * Bumped on every draft edit. A save belongs to the count it was made at; an
   * error to the count when it is shown (a server error: when its answer arrives).
   */
  readonly editCount: number
  readonly onItemChange: (itemId: string, draft: ItemDraft) => void
  /** Called with the edit count the save was submitted at, so later edits stay unsaved. */
  readonly onSaved: (atEdit: number) => void
}

/** The form's error, the edit it belongs to, and a counter so repeats re-announce. */
interface CheckInError {
  readonly text: string
  /** The item at fault, when the problem is one item's. */
  readonly itemId: string | null
  readonly atEdit: number
  readonly id: number
}

function CheckInItem({
  item,
  draft,
  fieldId,
  errorId,
  onChange,
}: {
  readonly item: SessionItem
  readonly draft: ItemDraft
  /** A DOM-safe id prefix for this item's fields. */
  readonly fieldId: string
  /** The form error's id, when that error is about this item. */
  readonly errorId: string | undefined
  readonly onChange: (draft: ItemDraft) => void
}): React.JSX.Element {
  const group = checkInFieldGroup(item.dose)
  const nameId = `${fieldId}-name`

  function setValue(index: number, value: string): void {
    onChange({ ...draft, values: draft.values.map((v, i) => (i === index ? value : v)) })
  }

  return (
    <li>
      <Card role="group" aria-labelledby={nameId} className="min-w-0 space-y-3 p-4 shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p id={nameId} className="min-w-0 font-semibold break-words">
            {item.name}
          </p>
          <ToggleGroup
            type="single"
            role="radiogroup"
            aria-label={`Result, ${item.name}`}
            aria-describedby={errorId}
            variant="outline"
            size="sm"
            value={draft.status ?? ''}
            onValueChange={(value) => {
              // A result, once chosen, stays chosen: ignore the un-press.
              const status = checkInStatusSchema.safeParse(value)
              if (status.success) onChange({ ...draft, status: status.data })
            }}
            className="flex-wrap justify-start"
          >
            {STATUS_OPTIONS.map((option) => (
              <ToggleGroupItem key={option.value} value={option.value}>
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        {draft.status !== 'skipped' && (
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-medium">{group.legend}</legend>
              <div className="flex flex-wrap gap-3">
                {group.fields.map((field, index) => (
                  <div key={field.label} className="w-24 space-y-1">
                    <Label htmlFor={`${fieldId}-v${index}`} className="text-sm">
                      {field.label}
                    </Label>
                    <Input
                      id={`${fieldId}-v${index}`}
                      type="number"
                      min={0}
                      step={field.inputMode === 'decimal' ? 'any' : 1}
                      inputMode={field.inputMode}
                      className="font-mono tabular-nums"
                      value={draft.values[index] ?? ''}
                      onChange={(e) => setValue(index, e.target.value)}
                    />
                  </div>
                ))}
              </div>
            </fieldset>
            {group.hasWeight && (
              <div className="w-36 space-y-1">
                <Label htmlFor={`${fieldId}-weight`} className="text-sm">
                  Weight
                </Label>
                <Input
                  id={`${fieldId}-weight`}
                  maxLength={MAX_WEIGHT_LENGTH}
                  value={draft.weight}
                  onChange={(e) => onChange({ ...draft, weight: e.target.value })}
                />
              </div>
            )}
          </div>
        )}

        <div className="space-y-1">
          <Label htmlFor={`${fieldId}-note`} className="text-sm">
            Note (optional)
          </Label>
          <Input
            id={`${fieldId}-note`}
            maxLength={MAX_NOTE_LENGTH}
            value={draft.note}
            onChange={(e) => onChange({ ...draft, note: e.target.value })}
          />
        </div>
      </Card>
    </li>
  )
}

function SaveStatus({
  pending,
  saved,
}: {
  readonly pending: boolean
  readonly saved: boolean
}): React.JSX.Element {
  if (pending) return <span className="text-muted-foreground">Saving…</span>
  if (!saved) return <span className="text-muted-foreground">Not saved yet.</span>
  return (
    <span className="inline-flex items-center gap-1.5 font-medium">
      <CircleCheck aria-hidden="true" className={`${ICON_CLASS} text-success`} />
      Saved. No AI call.
    </span>
  )
}

/**
 * The check-in for the chosen route: per item a result (Done / Partly /
 * Skipped) and the numbers in the item's own measure, then one save. The
 * drafts live with the session view (so a finished timer can mark an item
 * done); this owns only the save and its error. Saving never calls the AI.
 */
export function CheckInSection({
  eventId,
  route,
  drafts,
  saved,
  editCount,
  onItemChange,
  onSaved,
}: CheckInSectionProps): React.JSX.Element {
  const baseId = useId()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<CheckInError | null>(null)
  // The latest edit count, read when a save's answer arrives (after the await).
  const editCountRef = useRef(editCount)
  useEffect(() => {
    editCountRef.current = editCount
  }, [editCount])
  const headingId = `${baseId}-heading`
  const errorId = `${baseId}-error`
  // Any draft edit after the error was raised makes it stale, so it is hidden.
  const shownError = error !== null && error.atEdit === editCount ? error : null

  function showError(text: string, itemId: string | null, atEdit: number): void {
    setError((current) => ({ text, itemId, atEdit, id: (current?.id ?? 0) + 1 }))
  }

  function handleSave(): void {
    // aria-disabled, not disabled: a natively disabled button drops focus.
    if (pending) return
    const atEdit = editCount
    const built = buildCheckInResults(route.items, drafts)
    if ('error' in built) {
      showError(built.error, built.itemId ?? null, atEdit)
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

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="space-y-1">
        <h2 id={headingId} className="text-lg font-semibold">
          Check in
        </h2>
        <p className="text-muted-foreground text-sm">
          Prefilled from the plan. Change what differed.
        </p>
      </div>
      <ol aria-label="Check-in items" className="space-y-3">
        {route.items.map((item, index) => (
          <CheckInItem
            key={item.id}
            item={item}
            draft={drafts[index]!}
            // Plan ids are free text, so the DOM id uses the position.
            fieldId={`${baseId}-item-${index}`}
            errorId={shownError?.itemId === item.id ? errorId : undefined}
            onChange={(draft) => onItemChange(item.id, draft)}
          />
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" aria-disabled={pending} onClick={handleSave}>
          <Check aria-hidden="true" className={ICON_CLASS} />
          Save check-in
        </Button>
        <p aria-live="polite" className="text-sm">
          <SaveStatus pending={pending} saved={saved} />
        </p>
      </div>
      {/* Always mounted so it is a live region before text arrives; the text sits in a
          span keyed by a counter, so the same message twice is a new node, announced again. */}
      <p id={errorId} role="alert" className="text-destructive-text text-sm empty:hidden">
        {shownError !== null && <span key={shownError.id}>{shownError.text}</span>}
      </p>
    </section>
  )
}
