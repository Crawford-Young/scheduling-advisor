'use client'
import * as React from 'react'
import { flushSync } from 'react-dom'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Check, X } from 'lucide-react'
import { Badge, Button, Card, CardContent } from '@/lib/ui'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { DenyReasonForm } from '@/components/chat/deny-reason-form'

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
  const [denyByKeyboard, setDenyByKeyboard] = React.useState(false)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  const declinedRef = React.useRef<HTMLDivElement>(null)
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

  function handleDenyClick(event: React.MouseEvent): void {
    // A keyboard's click counts no presses.
    setDenyByKeyboard(event.detail === 0)
    setRefusal(null)
    setState('denying')
  }

  function handleCancel(): void {
    // Cancel goes with the box: Deny takes the focus it held.
    if (cardRef.current?.contains(document.activeElement)) denyRef.current?.focus()
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    const hadFocus = cardRef.current?.contains(document.activeElement)
    // Drawn at once: the box and the buttons go, and "Declined" takes their focus.
    flushSync(() => setState('denied'))
    if (hadFocus) declinedRef.current?.focus()
    onDeny(reason)
  }

  const dateTime = [date, time].filter(Boolean).join(' · ')

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4 max-[20rem]:px-2">
        <div ref={cardRef}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-[min(7rem,100%)] flex-1">
              <p className="text-card-foreground truncate text-sm font-medium max-[20rem]:wrap-anywhere max-[20rem]:whitespace-normal">
                {action}
              </p>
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
              <div className="flex shrink-0 flex-wrap items-center gap-3 max-[20rem]:shrink">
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
                  ref={denyRef}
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
              // The wrapper takes the focus: a focused Badge draws a ring.
              <div ref={declinedRef} tabIndex={-1} className="flex shrink-0 outline-none">
                <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
                  Declined
                </Badge>
              </div>
            )}
          </div>

          {refusal !== null && (
            <p role="alert" className="text-destructive-text mt-2 text-sm">
              {refusal}
            </p>
          )}

          {state === 'denying' && (
            <DenyReasonForm
              takesFocus={denyByKeyboard}
              disabled={submitting || bulk?.busy === true}
              reason={reason}
              onReasonChange={setReason}
              onCancel={handleCancel}
              onSend={handleSend}
            />
          )}
        </div>
      </CardContent>
    </Card>
  )
}
