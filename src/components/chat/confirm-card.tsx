'use client'
import * as React from 'react'
import { flushSync } from 'react-dom'
import { Check, X } from 'lucide-react'
import { useTrackedSave } from '@/components/chat/card-saves'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { DenyReasonForm } from '@/components/chat/deny-reason-form'
import { Badge, Button, Card, CardContent } from '@/lib/ui'

/** A refusal or a failure: the plain message the card shows while it stays open. */
export interface ConfirmRefusal {
  readonly error: string
}

/**
 * How a confirm ended: `'done'` once the change is made, `'open'` when it was
 * set aside (an ended session or an older build: a notice says what to do and
 * the card stays to confirm again), or a refusal shown on the card.
 */
export type ConfirmOutcome<R extends ConfirmRefusal> = 'done' | 'open' | R

/**
 * cybond-specs#50: how a card takes part in its message's "Confirm all". An
 * open, unanswered card joins with how to settle it, and leaves (the returned
 * function) once it is answered, declining or confirming on its own. No card
 * takes a click while the batch runs.
 */
export interface ConfirmCardBulk<R extends ConfirmRefusal> {
  readonly join: (settle: (outcome: ConfirmOutcome<R>) => void) => () => void
  readonly busy: boolean
  /** Whether the running batch sends this card, not only holds it. */
  readonly saving: boolean
}

export interface ConfirmCardProps<R extends ConfirmRefusal> {
  /** Names the card in the Confirm and Deny labels. */
  readonly name: string
  /** What it proposes, beside the actions. */
  readonly heading: React.ReactNode
  /** Full width, under the heading. */
  readonly children?: React.ReactNode
  /** Shown while a confirm is on its way, for a change that may take a while. */
  readonly savingText?: string
  /** Makes the change; `agreed` is the refusal the person answered with "go on". */
  readonly onConfirm: (agreed?: R) => Promise<ConfirmOutcome<R>>
  readonly onDeny: (reason: string) => void
  readonly bulk?: ConfirmCardBulk<R>
  /** What a refusal shows under its message; `goOn` confirms again, agreeing to it, unless `busy`. */
  readonly refusalDetail?: (refusal: R, goOn: () => void, busy: boolean) => React.ReactNode
}

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied'

/** A change that waits for ✓ or ✗ with a reason, shared by the event and the series cards. */
export function ConfirmCard<R extends ConfirmRefusal>({
  name,
  heading,
  children,
  savingText,
  onConfirm,
  onDeny,
  bulk,
  refusalDetail,
}: ConfirmCardProps<R>): React.JSX.Element {
  const [state, setState] = React.useState<CardState>('pending')
  const [reason, setReason] = React.useState('')
  const [denyByKeyboard, setDenyByKeyboard] = React.useState(false)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  const confirmRef = React.useRef<HTMLButtonElement>(null)
  // "Confirmed", "Declined" or the refusal: only one is ever drawn.
  const outcomeRef = React.useRef<HTMLDivElement>(null)
  // Set by a confirm pressed with focus in the card, which its button then loses.
  const focusOwedRef = React.useRef(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [refusal, setRefusal] = React.useState<R | null>(null)

  const settle = React.useCallback((outcome: ConfirmOutcome<R>): void => {
    if (outcome === 'done') setState('confirmed')
    else if (outcome !== 'open') setRefusal(outcome)
  }, [])

  const unanswered = state === 'pending' && !submitting && refusal === null
  const join = bulk?.join
  React.useEffect(() => {
    if (!unanswered || join === undefined) return
    return join(settle)
  }, [unanswered, join, settle])

  async function handleConfirm(agreed?: R): Promise<void> {
    focusOwedRef.current = cardRef.current?.contains(document.activeElement) === true
    setSubmitting(true)
    setRefusal(null)
    const outcome = await onConfirm(agreed)
    setSubmitting(false)
    settle(outcome)
  }

  const confirm = useTrackedSave(handleConfirm)
  const goOn = useTrackedSave(() => handleConfirm(refusal!))

  // Once the answer is in, hand back the focus the press lost, unless the
  // person has moved it somewhere else since.
  React.useEffect(() => {
    if (submitting || !focusOwedRef.current) return
    focusOwedRef.current = false
    if (document.activeElement === document.body || document.activeElement === confirmRef.current) {
      ;(outcomeRef.current ?? confirmRef.current)?.focus()
    }
  }, [submitting])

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
    if (hadFocus) outcomeRef.current?.focus()
    onDeny(reason)
  }

  const offered = state === 'pending' || state === 'denying'
  const busy = submitting || bulk?.busy === true
  const saving = submitting || bulk?.saving === true

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4 max-[20rem]:px-2">
        <div ref={cardRef}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-[min(7rem,100%)] flex-1">{heading}</div>

            {offered ? (
              <div className="flex shrink-0 flex-wrap items-center gap-3 max-[20rem]:shrink">
                <Button
                  ref={confirmRef}
                  variant="ghost"
                  size="icon"
                  aria-label={`Confirm: ${name}`}
                  onClick={confirm}
                  disabled={busy}
                  className={CONFIRM_BUTTON_CLASS}
                >
                  <Check className="h-4 w-4" />
                </Button>
                <Button
                  ref={denyRef}
                  variant="ghost"
                  size="icon"
                  aria-label={`Deny: ${name}`}
                  onClick={handleDenyClick}
                  disabled={busy}
                  className={DENY_BUTTON_CLASS}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ) : (
              // The wrapper takes the focus: a focused Badge draws a ring.
              <div ref={outcomeRef} tabIndex={-1} className="flex shrink-0 outline-none">
                <Badge
                  variant="outline"
                  className={state === 'confirmed' ? ACCEPTED_BADGE_CLASS : DECLINED_BADGE_CLASS}
                >
                  {state === 'confirmed' ? 'Confirmed' : 'Declined'}
                </Badge>
              </div>
            )}
          </div>

          {children}

          {saving && offered && savingText !== undefined && (
            <p className="text-muted-foreground mt-2 text-xs">{savingText}</p>
          )}

          {refusal !== null && (
            <>
              <div
                ref={outcomeRef}
                role="alert"
                tabIndex={-1}
                className="text-destructive-text mt-2 text-sm outline-none"
              >
                {refusal.error}
              </div>
              {refusalDetail?.(refusal, goOn, busy)}
            </>
          )}

          {state === 'denying' && (
            <DenyReasonForm
              takesFocus={denyByKeyboard}
              disabled={busy}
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
