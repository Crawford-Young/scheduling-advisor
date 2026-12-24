'use client'
import * as React from 'react'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Button } from '@/lib/ui'
import type { ActionConfirmOutcome } from '@/components/chat/action-confirm-card'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import { makeProposedActions, type ProposedActionCard } from '@/components/chat/proposed-action'
import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import { actionCardSummary, confirmedLines } from '@/lib/chat/card-signal'

// cybond-specs#50: "Confirm all" for the action cards one assistant message
// holds. Each open, unanswered versioned card joins the batch; with two or
// more, one control makes every change in a single server call (capped at
// MAX_BULK_ACTIONS), then each card shows its own outcome: done, its refusal
// line, or still open when the call was set aside, and the batch says how
// many it saved and how many it did not. One combined [CONFIRMED] line
// records every change made, so a batch costs one record-only turn.

type Settle = (outcome: ActionConfirmOutcome) => void

interface Member {
  readonly card: ProposedActionCard
  readonly settle: Settle
}

export interface ActionCardBatchValue {
  /** Adds a card, by its tool call id, until the returned function takes it out. */
  readonly join: (id: string, card: ProposedActionCard, settle: Settle) => () => void
  /** True while "Confirm all" runs; no card takes a click then. */
  readonly busy: boolean
}

const BatchContext = React.createContext<ActionCardBatchValue | null>(null)

/** The message's batch, or null outside one. */
export function useActionCardBatch(): ActionCardBatchValue | null {
  return React.useContext(BatchContext)
}

export const CONFIRM_ALL_LABEL = 'Confirm all'

/** A batch shows its control from this many open cards. */
const MIN_BATCH = 2

interface Tally {
  readonly saved: number
  readonly total: number
}

/** The batch's count after a Confirm all: how many it saved, and how many it did not. */
function tallyText({ saved, total }: Tally): string {
  const unsaved = total - saved
  return unsaved === 0
    ? `Saved ${saved} of ${total}.`
    : `Saved ${saved} of ${total}; ${unsaved} not saved.`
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

export function ActionCardBatch({
  children,
  append,
  onItemConfirmed,
}: ActionCardBatchProps): React.JSX.Element {
  const members = React.useRef(new Map<string, Member>())
  const [count, setCount] = React.useState(0)
  const [busy, setBusy] = React.useState(false)
  const [tally, setTally] = React.useState<Tally | null>(null)

  const join = React.useCallback(
    (id: string, card: ProposedActionCard, settle: Settle): (() => void) => {
      members.current.set(id, { card, settle })
      setCount(members.current.size)
      return () => {
        members.current.delete(id)
        setCount(members.current.size)
      }
    },
    [],
  )
  const value = React.useMemo(() => ({ join, busy }), [join, busy])

  async function confirmAll(): Promise<void> {
    const batch = [...members.current.values()].slice(0, MAX_BULK_ACTIONS)
    setBusy(true)
    const outcomes = await makeProposedActions(batch.map(({ card }) => card))
    setBusy(false)
    const done = batch.filter((_, i) => outcomes[i] === 'done')
    if (done.length > 0) {
      append?.({
        role: 'user',
        content: confirmedLines(done.map(({ card }) => actionCardSummary(card))),
      })
    }
    setTally({ saved: done.length, total: batch.length })
    batch.forEach(({ settle }, i) => settle(outcomes[i]!))
    for (const { card } of done)
      onItemConfirmed?.(card.action, card.entityType, card.date, card.time)
  }

  const confirm = useTrackedSave(confirmAll)

  return (
    <BatchContext.Provider value={value}>
      {children}
      {(count >= MIN_BATCH || tally !== null) && (
        <div className="flex items-center justify-end gap-3">
          {tally !== null && (
            <p role="status" className="text-muted-foreground text-sm">
              {tallyText(tally)}
            </p>
          )}
          {count >= MIN_BATCH && (
            <Button size="sm" variant="outline" onClick={confirm} disabled={busy}>
              {`${CONFIRM_ALL_LABEL} (${Math.min(count, MAX_BULK_ACTIONS)})`}
            </Button>
          )}
        </div>
      )}
    </BatchContext.Provider>
  )
}
