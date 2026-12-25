'use client'

import * as React from 'react'
import { ArrowDown, ArrowUp, ChevronDown, Trash2 } from 'lucide-react'
import { Button } from '@/lib/ui'
import { cn } from '@/lib/utils'
import { formatDose } from '@/lib/session-plan-format'
import { draftDose, type ExerciseDraft, type PlanDraftProblem } from '@/lib/session-plan-draft'
import { PlanExerciseFields } from './plan-exercise-fields'
import { formatIndex } from './plan-item'
import { moveIdOf, type MoveDirection } from './use-plan-editor'

const ICON_CLASS = 'size-4'
const UNNAMED = 'New exercise'
const LAST_EXERCISE_REASON = 'A plan needs at least one exercise.'

interface PlanEditorRowProps {
  readonly rowId: string
  readonly index: number
  readonly count: number
  readonly draft: ExerciseDraft
  readonly open: boolean
  readonly problem: PlanDraftProblem | null
  readonly onToggle: () => void
  readonly onChange: (draft: ExerciseDraft) => void
  readonly onMove: (direction: MoveDirection) => void
  readonly onRemove: () => void
  readonly onSwap: () => void
  readonly focusNext: (id: string) => void
}

/** One exercise: its name, dose and row buttons, and its fields while it is open. */
export function PlanEditorRow({
  rowId,
  index,
  count,
  draft,
  open,
  problem,
  onToggle,
  onChange,
  onMove,
  onRemove,
  onSwap,
  focusNext,
}: PlanEditorRowProps): React.JSX.Element {
  const name = draft.name.trim() === '' ? UNNAMED : draft.name.trim()
  const dose = draftDose(draft)
  const headingId = `${rowId}-heading`
  const fieldsId = `${rowId}-fields`
  const reasonId = `${rowId}-reason`
  const isFirst = index === 0
  const isLast = index === count - 1
  const isOnly = count === 1
  return (
    <li aria-labelledby={headingId} className="flex gap-3 py-3">
      <span
        aria-hidden="true"
        className="text-muted-foreground pt-0.5 font-mono text-sm tabular-nums"
      >
        {formatIndex(index)}
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
          <div className="min-w-0">
            <h3 id={headingId} className="font-semibold break-words">
              {name}
            </h3>
            {dose !== null && <p className="text-sm break-words">{formatDose(dose)}</p>}
          </div>
          <div className="flex shrink-0 items-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mr-auto h-11 max-sm:-ml-3"
              // Starts with the visible word, so voice control still matches it.
              aria-label={`Edit, ${name}`}
              aria-expanded={open}
              aria-controls={open ? fieldsId : undefined}
              onClick={onToggle}
            >
              Edit
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  ICON_CLASS,
                  'transition-transform motion-reduce:transition-none',
                  open && 'rotate-180',
                )}
              />
            </Button>
            {/* aria-disabled, not disabled: a natively disabled button drops focus. */}
            <Button
              id={moveIdOf(rowId, 'up')}
              type="button"
              variant="ghost"
              size="icon"
              className="size-11"
              aria-label={`Move ${name} up`}
              aria-disabled={isFirst}
              onClick={isFirst ? undefined : () => onMove('up')}
            >
              <ArrowUp aria-hidden="true" className={ICON_CLASS} />
            </Button>
            <Button
              id={moveIdOf(rowId, 'down')}
              type="button"
              variant="ghost"
              size="icon"
              className="size-11"
              aria-label={`Move ${name} down`}
              aria-disabled={isLast}
              onClick={isLast ? undefined : () => onMove('down')}
            >
              <ArrowDown aria-hidden="true" className={ICON_CLASS} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-11"
              aria-label={`Remove ${name}`}
              aria-disabled={isOnly}
              aria-describedby={isOnly ? reasonId : undefined}
              onClick={isOnly ? undefined : onRemove}
            >
              <Trash2 aria-hidden="true" className={ICON_CLASS} />
            </Button>
          </div>
        </div>
        {isOnly && (
          <p id={reasonId} className="sr-only">
            {LAST_EXERCISE_REASON}
          </p>
        )}
        {open && (
          <div id={fieldsId}>
            <PlanExerciseFields
              rowId={rowId}
              draft={draft}
              problem={problem}
              onChange={onChange}
              onSwap={onSwap}
              focusNext={focusNext}
            />
          </div>
        )}
      </div>
    </li>
  )
}
