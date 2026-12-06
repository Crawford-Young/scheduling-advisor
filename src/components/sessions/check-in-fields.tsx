'use client'

import * as React from 'react'
import { Input, Label, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { checkInFieldGroup, type ItemDraft } from '@/lib/check-in-draft'
import {
  MAX_NOTE_LENGTH,
  MAX_WEIGHT_LENGTH,
  checkInStatusSchema,
  type CheckInStatus,
  type SessionItem,
} from '@/lib/schemas/session-plan'

// The check-in's per-item pieces. The session view places the result choice in
// the item's row and the fields in its open details; the drafts and the save
// live in the view (`use-check-in-save.ts`). Inputs are h-11: 44 px on phones.

const FIELD_CLASS = 'h-11'

const STATUS_OPTIONS = [
  { value: 'done', label: 'Done' },
  { value: 'partial', label: 'Partly' },
  { value: 'skipped', label: 'Skipped' },
] as const

interface CheckInResultChoiceProps {
  readonly itemName: string
  readonly status: CheckInStatus | null
  /** The error's id, when the shown problem is about this item. */
  readonly describedBy: string | undefined
  readonly onChange: (status: CheckInStatus) => void
}

/** Done / Partly / Skipped for one item, as a radio group; a chosen result never un-presses. */
export function CheckInResultChoice({
  itemName,
  status,
  describedBy,
  onChange,
}: CheckInResultChoiceProps): React.JSX.Element {
  return (
    <ToggleGroup
      type="single"
      role="radiogroup"
      aria-label={`Result, ${itemName}`}
      aria-describedby={describedBy}
      variant="outline"
      size="lg"
      value={status ?? ''}
      onValueChange={(value) => {
        // A result, once chosen, stays chosen: ignore the un-press.
        const parsed = checkInStatusSchema.safeParse(value)
        if (parsed.success) onChange(parsed.data)
      }}
      className="flex-wrap justify-start"
    >
      {STATUS_OPTIONS.map((option) => (
        <ToggleGroupItem key={option.value} value={option.value} className="px-3">
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

interface CheckInFieldsProps {
  readonly item: SessionItem
  readonly draft: ItemDraft
  /** A DOM-safe id prefix for this item's fields. */
  readonly fieldId: string
  readonly onChange: (draft: ItemDraft) => void
}

/** The item's own measure (hidden when skipped), the weight where it has one, and a note. */
export function CheckInFields({
  item,
  draft,
  fieldId,
  onChange,
}: CheckInFieldsProps): React.JSX.Element {
  const group = checkInFieldGroup(item.dose)

  function setValue(index: number, value: string): void {
    onChange({ ...draft, values: draft.values.map((v, i) => (i === index ? value : v)) })
  }

  return (
    <div className="space-y-3">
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
                    className={`${FIELD_CLASS} font-mono tabular-nums`}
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
                className={FIELD_CLASS}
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
          className={FIELD_CLASS}
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
        />
      </div>
    </div>
  )
}
