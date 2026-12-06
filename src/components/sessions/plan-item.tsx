import * as React from 'react'
import { Card } from '@/lib/ui'
import { formatDose } from '@/lib/session-plan-format'
import type { SessionItem } from '@/lib/schemas/session-plan'
import { ExerciseDiagramView } from './exercise-diagram'

// Presentational pieces of a session plan, shared by the session page's
// interactive view (its rows' open details) and the read-only plan another
// person sees on a profile (cybond-specs#8). No state, no timers here.

const INDEX_PAD_WIDTH = 2
// In a narrow container a picture never outgrows the column it sits in.
const COMPACT_DIAGRAM_CLASS = 'max-w-full'

/** A plan item's 1-based position, zero-padded ("01"). */
export function formatIndex(index: number): string {
  return String(index + 1).padStart(INDEX_PAD_WIDTH, '0')
}

type CircuitPart = Extract<SessionItem['dose'], { kind: 'circuit' }>['parts'][number]

export function CueList({ cues }: { readonly cues: readonly string[] }): React.JSX.Element | null {
  if (cues.length === 0) return null
  return (
    <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
      {cues.map((cue, index) => (
        // Cues need not be unique, so the position keeps keys distinct.
        <li key={`${index}-${cue}`} className="break-words">
          {cue}
        </li>
      ))}
    </ul>
  )
}

export function CircuitParts({
  itemName,
  parts,
  compact,
}: {
  readonly itemName: string
  readonly parts: readonly CircuitPart[]
  readonly compact: boolean
}): React.JSX.Element {
  return (
    <ul aria-label={`${itemName} parts`} className="border-border space-y-3 border-l-2 pl-4">
      {parts.map((part) => (
        // Stacked on phones (always, when compact): beside a 40 px picture
        // the text column falls to ~70 px.
        <li
          key={part.id}
          className={compact ? 'flex flex-col gap-2' : 'flex flex-col gap-2 sm:flex-row sm:gap-3'}
        >
          {part.diagram !== undefined && (
            <ExerciseDiagramView
              diagram={part.diagram}
              itemName={part.name}
              size="part"
              className={compact ? COMPACT_DIAGRAM_CLASS : undefined}
            />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-medium break-words">{part.name}</p>
            <p className="text-sm break-words">{formatDose(part.dose)}</p>
            <CueList cues={part.cues ?? []} />
          </div>
        </li>
      ))}
    </ul>
  )
}

export interface PlanItemProps {
  readonly item: SessionItem
  readonly index: number
  readonly headingId: string
}

/**
 * One numbered plan item for a narrow container (a popover): picture, name,
 * variant, dose, cues and circuit parts. The picture always stacks above the
 * text, since the viewport breakpoint says nothing about the container's width.
 */
export function PlanItem({ item, index, headingId }: PlanItemProps): React.JSX.Element {
  return (
    <li aria-labelledby={headingId} className="min-w-0">
      <Card className="flex min-w-0 gap-3 p-3 shadow-none">
        <span aria-hidden="true" className="text-muted-foreground font-mono text-sm tabular-nums">
          {formatIndex(index)}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {item.diagram !== undefined && (
            <ExerciseDiagramView
              diagram={item.diagram}
              itemName={item.name}
              size="thumbnail"
              className={COMPACT_DIAGRAM_CLASS}
            />
          )}
          <div className="min-w-0 flex-1 space-y-2">
            <div className="min-w-0">
              <h3 id={headingId} className="font-semibold break-words">
                {item.name}
              </h3>
              {item.variant !== undefined && (
                <p className="text-muted-foreground text-sm break-words">{item.variant}</p>
              )}
            </div>
            <p className="text-sm break-words">{formatDose(item.dose)}</p>
            <CueList cues={item.cues} />
            {item.dose.kind === 'circuit' && (
              <CircuitParts itemName={item.name} parts={item.dose.parts} compact />
            )}
          </div>
        </div>
      </Card>
    </li>
  )
}
