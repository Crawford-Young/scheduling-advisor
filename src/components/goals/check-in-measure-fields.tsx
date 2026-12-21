'use client'

import * as React from 'react'
import { Input, Label, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import {
  measureFieldLabel,
  type CheckInMeasureField,
  type MeasureDraft,
  type MeasureDraftPart,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'

// "For your goals": the optional values a check-in asks for, one per prompt
// measure of the active goals its habit is linked to (cybond-specs#39). The
// drafts and the save live with the check-in that shows them (the session page
// and /check-in); this renders the fields. Inputs are h-11: 44 px on phones.
// A long measure name wraps anywhere, so it stays inside its fixed-width field.

const FIELD_CLASS = 'h-11 font-mono tabular-nums'
const NAME_CLASS = 'wrap-anywhere'
const LEGEND = 'For your goals'

const DONE_OPTIONS = [
  { value: '1', label: 'Done' },
  { value: '0', label: 'Not done' },
] as const

export interface CheckInMeasureFieldsProps {
  readonly fields: readonly CheckInMeasureField[]
  /** Edited drafts by measure id; an untouched field shows its saved value. */
  readonly drafts: MeasureDrafts
  /** A DOM-safe id prefix for these fields. */
  readonly idPrefix: string
  /** The row these fields belong to (an event title), added to every name where rows repeat. */
  readonly context?: string
  /** The measure the shown error is about. */
  readonly invalidId?: string | null
  /** The shown error's id, tied to the measure at fault. */
  readonly describedBy?: string
  readonly onChange: (measureId: string, draft: MeasureDraft) => void
}

interface FieldProps {
  readonly field: CheckInMeasureField
  readonly draft: MeasureDraft
  readonly id: string
  /** ", <row>" or ''. */
  readonly suffix: string
  readonly invalid: boolean
  readonly describedBy: string | undefined
  readonly onChange: (draft: MeasureDraft) => void
}

interface ErrorAria {
  readonly 'aria-invalid'?: true
  readonly 'aria-describedby'?: string
}

function errorAria(invalid: boolean, describedBy: string | undefined): ErrorAria {
  return invalid ? { 'aria-invalid': true, 'aria-describedby': describedBy } : {}
}

/**
 * `draft` with one box's text, and whether the browser could read it. The mark
 * is written only once a box was unreadable, so a plain edit hands up the bare draft.
 */
function withText(
  draft: MeasureDraft,
  part: MeasureDraftPart,
  text: string,
  unreadable: boolean,
): MeasureDraft {
  const edited = { ...draft, [part]: text }
  if (!unreadable && draft.unreadable?.[part] !== true) return edited
  return { ...edited, unreadable: { ...draft.unreadable, [part]: unreadable } }
}

/** A labelled number input; the accessible name repeats the visible label first. */
function NumberField({
  id,
  label,
  name,
  integer,
  draft,
  part,
  aria,
  onChange,
}: {
  readonly id: string
  readonly label: string
  readonly name: string
  readonly integer: boolean
  readonly draft: MeasureDraft
  readonly part: MeasureDraftPart
  readonly aria: ReturnType<typeof errorAria>
  readonly onChange: (draft: MeasureDraft) => void
}): React.JSX.Element {
  const value = draft[part]
  const marked = draft.unreadable?.[part] === true
  return (
    <div className="w-28 space-y-1">
      <Label htmlFor={id} className={`text-sm ${NAME_CLASS}`}>
        {label}
      </Label>
      <Input
        id={id}
        aria-label={name}
        {...aria}
        type="number"
        min={0}
        step={integer ? 1 : 'any'}
        inputMode={integer ? 'numeric' : 'decimal'}
        className={FIELD_CLASS}
        value={value}
        onChange={(e) =>
          onChange(withText(draft, part, e.target.value, e.target.validity.badInput))
        }
        // A number box reports '' for text it cannot read ("abc"), so typing it
        // into an empty box changes no value and fires no onChange: only the
        // input event tells the draft, so it is reported, not skipped as blank.
        onInput={(e) => {
          const box = e.currentTarget
          if (box.value !== value || box.validity.badInput === marked) return
          onChange(withText(draft, part, value, box.validity.badInput))
        }}
      />
    </div>
  )
}

function MeasureField({
  field,
  draft,
  id,
  suffix,
  invalid,
  describedBy,
  onChange,
}: FieldProps): React.JSX.Element {
  const aria = errorAria(invalid, describedBy)
  if (field.dimension === 'done') {
    return (
      <div className="space-y-1">
        <p className={`text-sm font-medium ${NAME_CLASS}`} aria-hidden="true">
          {field.name}
        </p>
        <ToggleGroup
          type="single"
          role="radiogroup"
          aria-label={`${field.name}${suffix}`}
          {...(invalid ? { 'aria-describedby': describedBy } : {})}
          variant="outline"
          size="lg"
          value={draft.done}
          // Un-pressing clears the answer: the measure is skipped.
          onValueChange={(done) => onChange({ ...draft, done })}
          className="flex-wrap justify-start"
        >
          {DONE_OPTIONS.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value} className="px-3">
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
    )
  }
  if (field.dimension === 'duration') {
    return (
      <fieldset aria-label={`${field.name}${suffix}`} className="min-w-0 space-y-1">
        <legend className={`text-sm font-medium ${NAME_CLASS}`} aria-hidden="true">
          {field.name}
        </legend>
        <div className="flex gap-3">
          <NumberField
            id={`${id}-hours`}
            label="Hours"
            name={`Hours, ${field.name}${suffix}`}
            integer
            draft={draft}
            part="hours"
            aria={aria}
            onChange={onChange}
          />
          <NumberField
            id={`${id}-minutes`}
            label="Minutes"
            name={`Minutes, ${field.name}${suffix}`}
            integer
            draft={draft}
            part="minutes"
            aria={aria}
            onChange={onChange}
          />
        </div>
      </fieldset>
    )
  }
  const label = measureFieldLabel(field)
  return (
    <NumberField
      id={id}
      label={label}
      name={`${label}${suffix}`}
      integer={field.dimension === 'count'}
      draft={draft}
      part="amount"
      aria={aria}
      onChange={onChange}
    />
  )
}

/** The optional goal values of one check-in; nothing when it asks for none. */
export function CheckInMeasureFields({
  fields,
  drafts,
  idPrefix,
  context,
  invalidId = null,
  describedBy,
  onChange,
}: CheckInMeasureFieldsProps): React.JSX.Element | null {
  if (fields.length === 0) return null
  const suffix = context === undefined ? '' : `, ${context}`
  return (
    <fieldset aria-label={`${LEGEND}${suffix}`} className="min-w-0 space-y-2">
      <legend className="text-sm font-semibold" aria-hidden="true">
        {LEGEND}
      </legend>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        {fields.map((field, index) => (
          <MeasureField
            key={field.id}
            field={field}
            draft={drafts[field.id] ?? field.initial}
            // Measure ids are uuids, but the position keeps the DOM id short.
            id={`${idPrefix}-m${index}`}
            suffix={suffix}
            invalid={invalidId === field.id}
            describedBy={describedBy}
            onChange={(draft) => onChange(field.id, draft)}
          />
        ))}
      </div>
    </fieldset>
  )
}
