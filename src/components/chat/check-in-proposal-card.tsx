'use client'
import * as React from 'react'
import { WalkProposalCard, type WalkCardProps } from '@/components/chat/walk-proposal-card'
import {
  CHECK_IN_STATUS_LABELS,
  checkInCardSummary,
  type CheckInProposal,
} from '@/lib/chat/check-in-proposal'
import { saveWalkCheckIn } from '@/server/actions/session-walk'

// Cy's check-in proposal (cybond-specs#5, "Walk me through it"). Its write is
// `saveWalkCheckIn`, on Confirm: it takes its identity from auth(), refuses a
// session that changed since the card was made, and saves through the session
// page's own action.

export interface CheckInProposalCardProps extends WalkCardProps {
  readonly proposal: CheckInProposal
}

const GENERIC_ERROR = "Couldn't save the check-in. Try again."
const WEIGHT_NOTE = 'Weights you log can carry over to later sessions in this series.'

export function CheckInProposalCard({
  proposal,
  ...card
}: CheckInProposalCardProps): React.JSX.Element {
  const {
    eventId,
    title,
    startAt,
    planVersion,
    routeId,
    routeName,
    results,
    lines,
    weightCarries,
  } = proposal
  return (
    <WalkProposalCard
      {...card}
      eventId={eventId}
      heading={`Check-in for ${title}`}
      routeName={routeName}
      summary={checkInCardSummary(proposal, false)}
      savedSummary={checkInCardSummary(proposal, true)}
      genericError={GENERIC_ERROR}
      save={() => saveWalkCheckIn({ eventId, startAt, planVersion, routeId, results })}
    >
      <ul className="divide-border mt-3 divide-y">
        {lines.map(({ name, planned, actual }, index) => {
          const { itemId, status, note } = results[index]!
          return (
            <li key={itemId} className="text-muted-foreground py-2 text-xs break-words">
              <div className="text-card-foreground flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0 break-words">{name}</span>
                <span className="shrink-0">{CHECK_IN_STATUS_LABELS[status]}</span>
              </div>
              {actual !== undefined && <p className="mt-0.5">{actual}</p>}
              <p className="mt-0.5">Planned: {planned}</p>
              {note !== undefined && <p className="mt-0.5">Note: {note}</p>}
            </li>
          )
        })}
      </ul>
      {weightCarries && <p className="text-muted-foreground mt-2 text-xs">{WEIGHT_NOTE}</p>}
    </WalkProposalCard>
  )
}
