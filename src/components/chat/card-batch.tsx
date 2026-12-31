'use client'
import * as React from 'react'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Button } from '@/lib/ui'
import type { ConfirmOutcome, ConfirmRefusal } from '@/components/chat/confirm-card'
import type { ChatAppendMessage } from '@/components/chat/proposal-card-shell'
import { confirmedLines } from '@/lib/chat/card-signal'

// cybond-specs#50: "Confirm all" for the cards of one kind that one assistant
// message holds. Each open, unanswered card joins the batch; with two or more,
// one control makes every change in a single server call (capped at `max`), then
// each card shows its own outcome: done, its refusal line, or still open when
// the call was set aside, and the batch says how many it saved and how many it
// did not. One combined [CONFIRMED] line records every change made, so a batch
// costs one record-only turn.

type Settle<R extends ConfirmRefusal> = (outcome: ConfirmOutcome<R>) => void

interface Member<C, R extends ConfirmRefusal> {
  readonly card: C
  readonly settle: Settle<R>
}

export interface CardBatchValue<C, R extends ConfirmRefusal> {
  /** Adds a card, by its own id, until the returned function takes it out. */
  readonly join: (id: string, card: C, settle: Settle<R>) => () => void
  /** True while "Confirm all" runs; no card takes a click then. */
  readonly busy: boolean
  /** The cards, by id, that the running "Confirm all" sends; the others only wait. */
  readonly saving: ReadonlySet<string>
}

const NONE_SAVING: ReadonlySet<string> = new Set()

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

export interface CardBatchProps<C, R extends ConfirmRefusal> {
  /** Where this kind's cards find their batch: another kind has its own. */
  readonly context: React.Context<CardBatchValue<C, R> | null>
  readonly label: string
  /** The most cards one press sends. */
  readonly max: number
  /** Makes every listed card's change, and answers each one's outcome in order. */
  readonly makeAll: (cards: readonly C[]) => Promise<readonly ConfirmOutcome<R>[]>
  readonly summaryOf: (card: C) => string
  readonly onDone: (card: C) => void
  readonly append?: (message: ChatAppendMessage) => void
  readonly children: React.ReactNode
}

export function CardBatch<C, R extends ConfirmRefusal>({
  context: BatchContext,
  label,
  max,
  makeAll,
  summaryOf,
  onDone,
  append,
  children,
}: CardBatchProps<C, R>): React.JSX.Element {
  const members = React.useRef(new Map<string, Member<C, R>>())
  const [count, setCount] = React.useState(0)
  const [saving, setSaving] = React.useState(NONE_SAVING)
  const busy = saving.size > 0
  const [tally, setTally] = React.useState<Tally | null>(null)

  const join = React.useCallback((id: string, card: C, settle: Settle<R>): (() => void) => {
    members.current.set(id, { card, settle })
    setCount(members.current.size)
    return () => {
      members.current.delete(id)
      setCount(members.current.size)
    }
  }, [])
  const value = React.useMemo(() => ({ join, busy, saving }), [join, busy, saving])

  async function confirmAll(): Promise<void> {
    const sent = [...members.current].slice(0, max)
    const batch = sent.map(([, member]) => member)
    setSaving(new Set(sent.map(([id]) => id)))
    const outcomes = await makeAll(batch.map(({ card }) => card))
    setSaving(NONE_SAVING)
    const done = batch.filter((_, i) => outcomes[i] === 'done')
    if (done.length > 0) {
      append?.({
        role: 'user',
        content: confirmedLines(done.map(({ card }) => summaryOf(card))),
      })
    }
    setTally({ saved: done.length, total: batch.length })
    batch.forEach(({ settle }, i) => settle(outcomes[i]!))
    done.forEach(({ card }) => onDone(card))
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
              {`${label} (${Math.min(count, max)})`}
            </Button>
          )}
        </div>
      )}
    </BatchContext.Provider>
  )
}
