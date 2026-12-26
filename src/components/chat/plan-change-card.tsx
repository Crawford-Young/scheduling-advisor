'use client'
import * as React from 'react'
import { WalkProposalCard, type WalkCardProps } from '@/components/chat/walk-proposal-card'
import {
  planChangeCardSummary,
  type PlanChangeLine,
  type PlanChangeProposal,
} from '@/lib/chat/plan-change'
import { saveWalkPlanChange } from '@/server/actions/session-walk'

// Cy's change to this session's plan (cybond-specs#2), before and after. Its
// write is `saveWalkPlanChange`, on Confirm. The card sends what to change, not
// a plan: the server makes the new plan from the stored one.

export interface PlanChangeCardProps extends WalkCardProps {
  readonly proposal: PlanChangeProposal
}

const GENERIC_ERROR = "Couldn't save the change. Try again."
const SCOPE_NOTE = 'This session only. Later sessions keep their plan.'
const SWAP_NOTE = 'A swapped exercise starts without cues, a picture or a weight.'
const DROPPED = 'Not in this session'

const ACTION_LABELS: Readonly<Record<PlanChangeLine['action'], string>> = {
  swap: 'Swap',
  lower: 'Less',
  drop: 'Drop',
}

interface ChangeRowProps {
  readonly name: string
  readonly label: string
  readonly before: string
  readonly after: string
}

function ChangeRow({ name, label, before, after }: ChangeRowProps): React.JSX.Element {
  return (
    <li className="py-2 text-xs">
      <div className="text-card-foreground flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 break-words">{name}</span>
        <span className="shrink-0">{label}</span>
      </div>
      <dl className="mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        <dt className="text-muted-foreground">Before</dt>
        <dd className="text-muted-foreground break-words">{before}</dd>
        <dt className="text-muted-foreground">After</dt>
        <dd className="text-card-foreground break-words">{after}</dd>
      </dl>
    </li>
  )
}

export function PlanChangeCard({ proposal, ...card }: PlanChangeCardProps): React.JSX.Element {
  const { eventId, title, startAt, planVersion, afterVersion, change, newIds } = proposal
  const { routeName, lines, order } = proposal
  return (
    <WalkProposalCard
      {...card}
      eventId={eventId}
      heading={`Plan change for ${title}`}
      routeName={routeName}
      summary={planChangeCardSummary(proposal, false)}
      savedSummary={planChangeCardSummary(proposal, true)}
      genericError={GENERIC_ERROR}
      save={() =>
        saveWalkPlanChange({ eventId, startAt, planVersion, afterVersion, change, newIds })
      }
    >
      <ul className="divide-border mt-3 divide-y">
        {lines.map(({ action, name, before, after = DROPPED }, index) => (
          <ChangeRow
            key={index}
            name={name}
            label={ACTION_LABELS[action]}
            before={before}
            after={after}
          />
        ))}
        {order !== undefined && (
          <ChangeRow
            name="Order"
            label="New order"
            before={order.before.join(', ')}
            after={order.after.join(', ')}
          />
        )}
      </ul>
      {lines.some(({ action }) => action === 'swap') && (
        <p className="text-muted-foreground mt-1 text-xs">{SWAP_NOTE}</p>
      )}
      <p className="text-muted-foreground mt-1 text-xs">{SCOPE_NOTE}</p>
    </WalkProposalCard>
  )
}
