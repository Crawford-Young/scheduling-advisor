'use client'

import * as React from 'react'
import { useId, useState } from 'react'
import { Badge, Card, ToggleGroup, ToggleGroupItem } from '@/lib/ui'
import { formatDose, formatItemCount } from '@/lib/session-plan-format'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'

const INDEX_PAD_WIDTH = 2
const MEDICAL_LINE = 'This plan is not medical advice.'

interface SessionPlanViewProps {
  readonly plan: SessionPlan | null
  /** Planned length in whole minutes, or null when the event has no timed range. */
  readonly durationMin: number | null
}

type CircuitPart = Extract<SessionItem['dose'], { kind: 'circuit' }>['parts'][number]

function CueList({ cues }: { readonly cues: readonly string[] }): React.JSX.Element | null {
  if (cues.length === 0) return null
  return (
    <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
      {cues.map((cue, index) => (
        // Cues need not be unique, so the position keeps keys distinct.
        <li key={`${index}-${cue}`}>{cue}</li>
      ))}
    </ul>
  )
}

function CircuitParts({
  itemName,
  parts,
}: {
  readonly itemName: string
  readonly parts: readonly CircuitPart[]
}): React.JSX.Element {
  return (
    <ul aria-label={`${itemName} parts`} className="border-border space-y-3 border-l-2 pl-4">
      {parts.map((part) => (
        <li key={part.id} className="space-y-1">
          <p className="font-medium break-words">{part.name}</p>
          <p className="text-sm">{formatDose(part.dose)}</p>
          <CueList cues={part.cues ?? []} />
        </li>
      ))}
    </ul>
  )
}

function PlanItem({
  item,
  index,
  headingId,
}: {
  readonly item: SessionItem
  readonly index: number
  readonly headingId: string
}): React.JSX.Element {
  return (
    <li aria-labelledby={headingId}>
      <Card className="flex gap-4 p-4 shadow-none">
        <span aria-hidden="true" className="text-muted-foreground font-mono text-sm tabular-nums">
          {String(index + 1).padStart(INDEX_PAD_WIDTH, '0')}
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <h3 id={headingId} className="font-semibold break-words">
              {item.name}
            </h3>
            {item.variant !== undefined && (
              <p className="text-muted-foreground text-sm break-words">{item.variant}</p>
            )}
          </div>
          <p className="text-sm">{formatDose(item.dose)}</p>
          <CueList cues={item.cues} />
          {item.dose.kind === 'circuit' && (
            <CircuitParts itemName={item.name} parts={item.dose.parts} />
          )}
        </div>
      </Card>
    </li>
  )
}

/**
 * The session's stats line, route chooser and ordered item list. The route
 * choice is client state only (first route by default) — the check-in slice
 * stores the route taken; nothing is persisted here.
 */
export function SessionPlanView({ plan, durationMin }: SessionPlanViewProps): React.JSX.Element {
  const baseId = useId()
  // sessionPlanSchema guarantees at least one route, so routes[0] always exists.
  const [routeId, setRouteId] = useState(plan === null ? '' : plan.routes[0]!.id)
  const route =
    plan === null ? null : (plan.routes.find((r) => r.id === routeId) ?? plan.routes[0]!)
  const hasChoice = plan !== null && plan.routes.length > 1
  const helpId = `${baseId}-route-help`

  return (
    <div className="space-y-6">
      {(durationMin !== null || route !== null) && (
        <p
          data-testid="session-stats"
          className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
        >
          {durationMin !== null && <span>{durationMin} min</span>}
          {route !== null && <span>{formatItemCount(route.items.length)}</span>}
          {hasChoice && route !== null && (
            <Badge asChild variant="secondary">
              <span>{route.name}</span>
            </Badge>
          )}
        </p>
      )}

      {hasChoice && (
        <div className="space-y-2">
          <ToggleGroup
            type="single"
            role="radiogroup"
            aria-label="Route"
            aria-describedby={helpId}
            variant="outline"
            value={routeId}
            onValueChange={(value) => {
              // A single ToggleGroup lets the pressed item un-press; a route
              // must always be chosen, so ignore the empty value.
              if (value !== '') setRouteId(value)
            }}
            className="flex-wrap justify-start"
          >
            {plan.routes.map((r) => (
              <ToggleGroupItem key={r.id} value={r.id}>
                {r.name}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p id={helpId} className="text-muted-foreground text-sm">
            Chosen when you start.
          </p>
        </div>
      )}

      {route === null ? (
        <div className="border-border space-y-1 rounded-xl border border-dashed p-6 text-center">
          <h2 className="font-semibold">No session plan yet</h2>
          <p className="text-muted-foreground text-sm">
            Cy or you can add one later, with the exercises and how much of each.
          </p>
        </div>
      ) : (
        <section aria-labelledby={`${baseId}-plan`} className="space-y-4">
          <h2 id={`${baseId}-plan`} className="text-lg font-semibold">
            Plan
          </h2>
          <ol aria-label="Plan items" className="space-y-3">
            {route.items.map((item, index) => (
              <PlanItem
                key={item.id}
                item={item}
                index={index}
                // Plan ids are free text (may hold spaces), so the DOM id uses the position.
                headingId={`${baseId}-item-${index}`}
              />
            ))}
          </ol>
          <p className="text-muted-foreground text-sm">{MEDICAL_LINE}</p>
        </section>
      )}
    </div>
  )
}
