'use client'

import * as React from 'react'
import { Plus, Replace, Trash2 } from 'lucide-react'
import { Button } from '@/lib/ui'
import { MAX_CIRCUIT_PARTS } from '@/lib/schemas/session-plan'
import {
  blankPart,
  type DoseDraft,
  type DoseKind,
  type ExerciseDraft,
  type PartDraft,
  type PlanDraftProblem,
} from '@/lib/session-plan-draft'
import { CuesField, DoseFields, PlanTextField, type FieldProblem } from './plan-dose-fields'
import { fieldIdOf, partIdOf } from './use-plan-editor'

const ICON_CLASS = 'size-4'
const PART_KINDS: readonly DoseKind[] = ['sets', 'hold', 'duration', 'intervals']
const EXERCISE_KINDS: readonly DoseKind[] = [...PART_KINDS, 'circuit']
const LAST_PART_REASON = 'A circuit needs at least one exercise.'
const FULL_CIRCUIT_REASON = `A circuit can have at most ${MAX_CIRCUIT_PARTS} exercises.`

interface CircuitPartFieldsProps {
  readonly id: string
  readonly position: number
  readonly part: PartDraft
  readonly isOnly: boolean
  readonly problem: FieldProblem | null
  readonly onChange: (part: PartDraft) => void
  readonly onRemove: () => void
}

function CircuitPartFields({
  id,
  position,
  part,
  isOnly,
  problem,
  onChange,
  onRemove,
}: CircuitPartFieldsProps): React.JSX.Element {
  const label = `Circuit exercise ${position}`
  const reasonId = `${id}-reason`
  const setDose = (dose: DoseDraft): void => onChange({ ...part, dose })
  return (
    <div role="group" aria-label={label} className="space-y-4 py-4">
      <div className="flex items-center justify-between gap-3">
        <p aria-hidden="true" className="text-sm font-semibold">
          {label}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label={`Remove circuit exercise ${position}`}
          aria-disabled={isOnly}
          aria-describedby={isOnly ? reasonId : undefined}
          onClick={isOnly ? undefined : onRemove}
        >
          <Trash2 aria-hidden="true" className={ICON_CLASS} />
        </Button>
      </div>
      {isOnly && (
        <p id={reasonId} className="sr-only">
          {LAST_PART_REASON}
        </p>
      )}
      <PlanTextField
        ownerId={id}
        field="name"
        label="Name"
        value={part.name}
        problem={problem}
        onChange={(name) => onChange({ ...part, name })}
      />
      <DoseFields
        ownerId={id}
        dose={part.dose}
        kinds={PART_KINDS}
        problem={problem}
        onKindChange={setDose}
        onChange={setDose}
      />
      <CuesField
        ownerId={id}
        value={part.cues}
        problem={problem}
        onChange={(cues) => onChange({ ...part, cues })}
      />
    </div>
  )
}

interface PlanExerciseFieldsProps {
  readonly rowId: string
  readonly draft: ExerciseDraft
  /** The failed save's problem, when it is in this exercise. */
  readonly problem: PlanDraftProblem | null
  readonly onChange: (draft: ExerciseDraft) => void
  readonly onSwap: () => void
  readonly focusNext: (id: string) => void
}

/** An open row: everything about one exercise, and its circuit's exercises. */
export function PlanExerciseFields({
  rowId,
  draft,
  problem,
  onChange,
  onSwap,
  focusNext,
}: PlanExerciseFieldsProps): React.JSX.Element {
  const { parts } = draft
  const own = problem?.partId === null ? problem : null
  const partsHeadingId = `${rowId}-parts`
  const fullId = `${rowId}-parts-full`
  const isFull = parts.length >= MAX_CIRCUIT_PARTS

  /** A circuit always has an exercise, so choosing one starts it with a blank. */
  function changeKind(dose: DoseDraft): void {
    const needsPart = dose.kind === 'circuit' && parts.length === 0
    onChange({ ...draft, dose, parts: needsPart ? [blankPart()] : parts })
  }

  function removePart(index: number): void {
    onChange({ ...draft, parts: parts.filter((_, i) => i !== index) })
    focusNext(partsHeadingId)
  }

  function addPart(): void {
    onChange({ ...draft, parts: [...parts, blankPart()] })
    focusNext(fieldIdOf(partIdOf(rowId, parts.length), 'name'))
  }

  return (
    <div className="space-y-4 pt-1">
      <div className="grid gap-4 sm:grid-cols-2">
        <PlanTextField
          ownerId={rowId}
          field="name"
          label="Name"
          value={draft.name}
          problem={own}
          onChange={(name) => onChange({ ...draft, name })}
        />
        <PlanTextField
          ownerId={rowId}
          field="variant"
          label="Version (optional)"
          value={draft.variant}
          problem={own}
          onChange={(variant) => onChange({ ...draft, variant })}
        />
      </div>
      <DoseFields
        ownerId={rowId}
        dose={draft.dose}
        kinds={EXERCISE_KINDS}
        problem={own}
        onKindChange={changeKind}
        onChange={(dose) => onChange({ ...draft, dose })}
      />
      <CuesField
        ownerId={rowId}
        value={draft.cues}
        problem={own}
        onChange={(cues) => onChange({ ...draft, cues })}
      />
      {draft.dose.kind === 'circuit' && (
        <div className="border-border border-l-2 pl-4">
          <h4
            id={partsHeadingId}
            tabIndex={-1}
            className="text-sm font-semibold focus-visible:outline-none"
          >
            Exercises in this circuit
          </h4>
          <div className="divide-border divide-y">
            {parts.map((part, index) => (
              <CircuitPartFields
                key={part.id}
                id={partIdOf(rowId, index)}
                position={index + 1}
                part={part}
                isOnly={parts.length === 1}
                problem={problem?.partId === part.id ? problem : null}
                onChange={(next) =>
                  onChange({ ...draft, parts: parts.map((p, i) => (i === index ? next : p)) })
                }
                onRemove={() => removePart(index)}
              />
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            className="h-11"
            aria-disabled={isFull}
            aria-describedby={isFull ? fullId : undefined}
            onClick={isFull ? undefined : addPart}
          >
            <Plus aria-hidden="true" className={ICON_CLASS} />
            Add exercise to circuit
          </Button>
          {isFull && (
            <p id={fullId} className="text-muted-foreground pt-2 text-sm">
              {FULL_CIRCUIT_REASON}
            </p>
          )}
        </div>
      )}
      <Button type="button" variant="outline" className="h-11" onClick={onSwap}>
        <Replace aria-hidden="true" className={ICON_CLASS} />
        Swap for another exercise
      </Button>
    </div>
  )
}
