import * as React from 'react'
import { useId } from 'react'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { PlanItem } from './plan-item'

export const MEDICAL_LINE = 'This plan is not medical advice.'
const SINGLE_ROUTE_LIST_NAME = 'Plan items'

interface ReadOnlyPlanProps {
  readonly plan: SessionPlan
  /** False for a parent that shows several plans and says the line once itself. */
  readonly medicalLine?: boolean
}

/**
 * A session plan shown read-only, for another person's shared exercise block
 * (cybond-specs#8, ruling Q4): every route's items with their doses, cues and
 * diagrams. No timers, no route chooser, no check-in — those belong to the
 * owner's session page. Compact, for a narrow popover.
 */
export function ReadOnlyPlan({ plan, medicalLine = true }: ReadOnlyPlanProps): React.JSX.Element {
  const baseId = useId()
  const hasChoice = plan.routes.length > 1
  return (
    <div className="max-w-full min-w-0 space-y-3">
      {plan.routes.map((route, routeIndex) => {
        // Plan ids are free text (may hold spaces), so DOM ids use positions.
        const routeId = `${baseId}-route-${routeIndex}`
        return (
          <div key={route.id} className="space-y-2">
            {hasChoice && (
              <p id={routeId} className="text-foreground text-sm font-medium break-words">
                {route.name}
              </p>
            )}
            <ol
              aria-labelledby={hasChoice ? routeId : undefined}
              aria-label={hasChoice ? undefined : SINGLE_ROUTE_LIST_NAME}
              className="space-y-2"
            >
              {route.items.map((item, index) => (
                <PlanItem
                  key={item.id}
                  item={item}
                  index={index}
                  headingId={`${routeId}-item-${index}`}
                />
              ))}
            </ol>
          </div>
        )
      })}
      {medicalLine && <p className="text-muted-foreground text-xs">{MEDICAL_LINE}</p>}
    </div>
  )
}
