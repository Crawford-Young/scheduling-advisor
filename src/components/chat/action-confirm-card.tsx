'use client'
import * as React from 'react'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Check, X } from 'lucide-react'
import { Badge, Button, Card, CardContent, Input } from '@/lib/ui'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'

export interface ActionConfirmCardProps {
  readonly action: string
  // 'habit' | 'goal' | 'activity' are legacy — proposeAction emits only
  // 'event' since habits slice 2 retired activities ('habit'/'goal' went at
  // the A7 rewrite), but old persisted messages still render this card with
  // those values, so they stay in the union.
  readonly entityType: 'habit' | 'goal' | 'event' | 'activity'
  readonly date?: string
  readonly time?: string
  readonly detail?: string
  /** Makes the change (cybond-specs#52), or sends a legacy card's line. */
  readonly onConfirm: () => Promise<ActionConfirmOutcome>
  readonly onDeny: (reason: string) => void
  /** The message's "Confirm all" batch, when this card can join one (cybond-specs#50). */
  readonly bulk?: ActionCardBulk
}

/**
 * cybond-specs#50: how a card takes part in its message's "Confirm all". An
 * open, unanswered card joins with how to settle it, and leaves (the returned
 * function) once it is answered, declining or confirming on its own. No card
 * takes a click while the batch runs.
 */
export interface ActionCardBulk {
  readonly join: (settle: (outcome: ActionConfirmOutcome) => void) => () => void
  readonly busy: boolean
}

/** A refusal or a failure: the plain message the card shows while it stays open. */
export interface ActionConfirmRefusal {
  readonly error: string
}

/**
 * How a confirm ended: `'done'` once the change is made, `'open'` when it was
 * set aside (an ended session or an older build: a notice says what to do and
 * the card stays to confirm again), or a refusal shown on the card.
 */
export type ActionConfirmOutcome = 'done' | 'open' | ActionConfirmRefusal

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied'

export function ActionConfirmCard({
  action,
  entityType,
  date,
  time,
  detail,
  onConfirm,
  onDeny,
  bulk,
}: ActionConfirmCardProps): React.JSX.Element {
  const [state, setState] = React.useState<CardState>('pending')
  const [reason, setReason] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [refusal, setRefusal] = React.useState<string | null>(null)

  const settle = React.useCallback((outcome: ActionConfirmOutcome): void => {
    if (outcome === 'done') setState('confirmed')
    else if (outcome !== 'open') setRefusal(outcome.error)
  }, [])

  const unanswered = state === 'pending' && !submitting && refusal === null
  const join = bulk?.join
  React.useEffect(() => {
    if (!unanswered || join === undefined) return
    return join(settle)
  }, [unanswered, join, settle])

  async function handleConfirm(): Promise<void> {
    setSubmitting(true)
    setRefusal(null)
    const outcome = await onConfirm()
    setSubmitting(false)
    settle(outcome)
  }

  const confirm = useTrackedSave(handleConfirm)

  function handleDenyClick(): void {
    setRefusal(null)
    setState('denying')
  }

  function handleCancel(): void {
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    setState('denied')
    onDeny(reason)
  }

  const dateTime = [date, time].filter(Boolean).join(' · ')

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-card-foreground truncate text-sm font-medium">{action}</p>
            {dateTime && (
              <p className="text-muted-foreground mt-0.5 text-xs">
                {dateTime}
                {/* One neutral tone for every type: the word names it. A span,
                    since a div is invalid inside this <p>. */}
                <Badge
                  asChild
                  variant="secondary"
                  className="ml-2 text-[10px] tracking-wide uppercase"
                >
                  <span>{entityType}</span>
                </Badge>
              </p>
            )}
            {detail && <p className="text-muted-foreground mt-1 text-xs">{detail}</p>}
          </div>

          {state === 'pending' || state === 'denying' ? (
            <div className="flex shrink-0 items-center gap-3">
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Confirm: ${action}`}
                onClick={confirm}
                disabled={submitting || bulk?.busy === true}
                className={CONFIRM_BUTTON_CLASS}
              >
                <Check className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Deny: ${action}`}
                onClick={handleDenyClick}
                disabled={submitting || bulk?.busy === true}
                className={DENY_BUTTON_CLASS}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ) : state === 'confirmed' ? (
            <Badge variant="outline" className={ACCEPTED_BADGE_CLASS}>
              Confirmed
            </Badge>
          ) : (
            <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
              Declined
            </Badge>
          )}
        </div>

        {refusal !== null && (
          <p role="alert" className="text-destructive-text mt-2 text-sm">
            {refusal}
          </p>
        )}

        {state === 'denying' && (
          <div className="mt-3 space-y-2">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why not? (optional)"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" aria-label="Cancel" onClick={handleCancel}>
                Cancel
              </Button>
              <Button size="sm" aria-label="Send" onClick={handleSend}>
                Send
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
