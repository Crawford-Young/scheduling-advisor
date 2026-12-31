'use client'
import * as React from 'react'
import type { ActionConfirmRefusal } from '@/components/chat/action-confirm-card'
import { CardBatch, CONFIRM_ALL_LABEL, type CardBatchValue } from '@/components/chat/card-batch'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import { makeProposedActions, type ProposedActionCard } from '@/components/chat/proposed-action'
import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import { actionCardSummary } from '@/lib/chat/card-signal'

type ActionCardBatchValue = CardBatchValue<ProposedActionCard, ActionConfirmRefusal>

const ActionBatchContext = React.createContext<ActionCardBatchValue | null>(null)

/** The message's batch, or null outside one. */
export function useActionCardBatch(): ActionCardBatchValue | null {
  return React.useContext(ActionBatchContext)
}

export interface ActionCardBatchProps {
  readonly children: React.ReactNode
  readonly append?: (message: ChatAppendMessage) => void
  readonly onItemConfirmed?: (
    action: string,
    entityType: 'habit' | 'goal' | 'event',
    date?: string,
    time?: string,
  ) => void
}

/** "Confirm all" for a message's open, versioned action cards (cybond-specs#50). */
export function ActionCardBatch({
  children,
  append,
  onItemConfirmed,
}: ActionCardBatchProps): React.JSX.Element {
  return (
    <CardBatch
      context={ActionBatchContext}
      label={CONFIRM_ALL_LABEL}
      max={MAX_BULK_ACTIONS}
      makeAll={makeProposedActions}
      summaryOf={actionCardSummary}
      onDone={(card) => onItemConfirmed?.(card.action, card.entityType, card.date, card.time)}
      append={append}
    >
      {children}
    </CardBatch>
  )
}
