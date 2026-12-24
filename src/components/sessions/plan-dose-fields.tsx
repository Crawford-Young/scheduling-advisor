'use client'

import * as React from 'react'
import { FormField, type FieldAria } from '@/components/goals/form-field'
import {
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from '@/lib/ui'
import { cn } from '@/lib/utils'
import {
  DOSE_FIELDS,
  withDoseKind,
  type DoseDraft,
  type DoseField,
  type DoseKind,
  type PlanField,
} from '@/lib/session-plan-draft'
import { fieldIdOf } from './use-plan-editor'

const KIND_LABELS: Readonly<Record<DoseKind, string>> = {
  sets: 'Sets and reps',
  hold: 'Holds',
  duration: 'Time',
  intervals: 'Intervals',
  circuit: 'Circuit',
}

interface DoseFieldLook {
  readonly label: string
  readonly inputMode: 'numeric' | 'decimal' | 'text'
}

const DOSE_FIELD_LOOKS: Readonly<Record<DoseField, DoseFieldLook>> = {
  sets: { label: 'Sets', inputMode: 'numeric' },
  repsMin: { label: 'Lowest reps', inputMode: 'numeric' },
  repsMax: { label: 'Highest reps', inputMode: 'numeric' },
  holds: { label: 'Holds', inputMode: 'numeric' },
  holdSec: { label: 'Hold (seconds)', inputMode: 'numeric' },
  minutes: { label: 'Time (minutes)', inputMode: 'decimal' },
  rounds: { label: 'Rounds', inputMode: 'numeric' },
  workSec: { label: 'Work (seconds)', inputMode: 'numeric' },
  restSec: { label: 'Rest (seconds)', inputMode: 'numeric' },
  weight: { label: 'Weight', inputMode: 'text' },
  effort: { label: 'Effort', inputMode: 'text' },
  workEffort: { label: 'Work effort', inputMode: 'text' },
  restEffort: { label: 'Rest effort', inputMode: 'text' },
}

const CUES_HINT = 'One per line.'

/** The field of this exercise a failed save points at. */
export interface FieldProblem {
  readonly field: PlanField
  readonly message: string
}

function errorFor(problem: FieldProblem | null, field: PlanField): string | undefined {
  return problem?.field === field ? problem.message : undefined
}

interface PlanTextFieldProps {
  readonly ownerId: string
  readonly field: PlanField
  readonly label: string
  readonly value: string
  readonly problem: FieldProblem | null
  readonly inputMode?: DoseFieldLook['inputMode']
  readonly className?: string
  readonly onChange: (value: string) => void
}

/** One labelled text field, carrying the save's problem when it is this field's. */
export function PlanTextField({
  ownerId,
  field,
  label,
  value,
  problem,
  inputMode = 'text',
  className,
  onChange,
}: PlanTextFieldProps): React.JSX.Element {
  return (
    <FormField
      id={fieldIdOf(ownerId, field)}
      label={label}
      error={errorFor(problem, field)}
      className={cn('min-w-0', className)}
    >
      {(aria) => (
        <Input
          {...aria}
          autoComplete="off"
          // Text, not type="number": what was typed stays readable when it isn't a number.
          inputMode={inputMode}
          className={cn('h-11', inputMode !== 'text' && 'font-mono tabular-nums')}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </FormField>
  )
}

interface CuesFieldProps {
  readonly ownerId: string
  readonly value: string
  readonly problem: FieldProblem | null
  readonly onChange: (value: string) => void
}

export function CuesField({
  ownerId,
  value,
  problem,
  onChange,
}: CuesFieldProps): React.JSX.Element {
  const id = fieldIdOf(ownerId, 'cues')
  const hintId = `${id}-hint`
  const describedBy = (aria: FieldAria): string =>
    [hintId, aria['aria-describedby']].filter((part) => part !== undefined).join(' ')
  return (
    <FormField id={id} label="Cues" error={errorFor(problem, 'cues')}>
      {(aria) => (
        <>
          <p id={hintId} className="text-muted-foreground text-sm">
            {CUES_HINT}
          </p>
          <Textarea
            {...aria}
            aria-describedby={describedBy(aria)}
            className="min-h-20"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        </>
      )}
    </FormField>
  )
}

interface DoseFieldsProps {
  readonly ownerId: string
  readonly dose: DoseDraft
  /** The types offered: a circuit's own exercises can't be circuits. */
  readonly kinds: readonly DoseKind[]
  readonly problem: FieldProblem | null
  readonly onKindChange: (dose: DoseDraft) => void
  readonly onChange: (dose: DoseDraft) => void
}

/** The type and the fields that type has. Switching types keeps what was typed. */
export function DoseFields({
  ownerId,
  dose,
  kinds,
  problem,
  onKindChange,
  onChange,
}: DoseFieldsProps): React.JSX.Element {
  const typeId = `${ownerId}-type`
  const sideId = `${ownerId}-side`
  return (
    <>
      <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-4">
        <div className="col-span-2 space-y-2">
          <Label htmlFor={typeId}>Type</Label>
          <Select
            value={dose.kind}
            onValueChange={(kind) => onKindChange(withDoseKind(dose, kind as DoseKind))}
          >
            <SelectTrigger id={typeId} aria-label="Type" className="h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {kinds.map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {KIND_LABELS[kind]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="col-span-2 flex h-11 items-center gap-2">
          {/* aria-labelledby: a <label for> does not name a switch <button> in the
              browser's axe button-name check. */}
          <Switch
            id={sideId}
            checked={dose.perSide}
            onCheckedChange={(perSide) => onChange({ ...dose, perSide })}
            aria-labelledby={`${sideId}-label`}
          />
          <Label id={`${sideId}-label`} htmlFor={sideId}>
            Each side
          </Label>
        </div>
      </div>
      <div className="grid grid-cols-2 items-start gap-3 sm:grid-cols-4">
        {DOSE_FIELDS[dose.kind].map((field) => {
          const { label, inputMode } = DOSE_FIELD_LOOKS[field]
          return (
            <PlanTextField
              key={field}
              ownerId={ownerId}
              field={field}
              label={label}
              inputMode={inputMode}
              className={inputMode === 'text' ? 'col-span-2' : undefined}
              value={dose[field]}
              problem={problem}
              onChange={(value) => onChange({ ...dose, [field]: value })}
            />
          )
        })}
      </div>
    </>
  )
}
