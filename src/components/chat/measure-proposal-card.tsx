'use client'
import * as React from 'react'
import { flushSync } from 'react-dom'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Check, X } from 'lucide-react'
import { Badge, Button, Card, CardContent } from '@/lib/ui'
import { logMeasureEntry } from '@/server/actions/measures'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { confirmedLine, denyLine, measureCardSummary } from '@/lib/chat/card-signal'
import type { MeasureEntryProposal } from '@/lib/chat/measure-proposal'
import { formatLocalDate } from '@/lib/goals/view'
import { noticeActionError } from '@/lib/action-error-notice'
import { UnsureLog } from '@/components/goals/unsure-log'
import { mayBeStored } from '@/lib/may-be-stored'
import { NOTHING_SAVED } from '@/lib/refusals'
import { ENTRY_SAVE_FAILED, FUTURE_ENTRY_ERROR } from '@/lib/schemas/goals'
import { focusInPlace } from '@/lib/focus-in-place'
import { DenyReasonForm } from '@/components/chat/deny-reason-form'

// Cy's measure-entry proposal (cybond-specs#39 slice 4). Showing the card
// writes nothing. The ONE write is `logMeasureEntry`, called here when the
// person presses Confirm: the action takes its identity from auth(), reads the
// measure back as the caller's own and checks the range, unit and day again,
// so a proposal naming a measure that is not theirs fails there too. Every
// field renders as text: no model-written markup reaches the DOM.

export interface MeasureProposalCardProps {
  readonly proposal: MeasureEntryProposal
  readonly append?: (message: ChatAppendMessage) => void
}

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied' | 'error' | 'unsure'

const INVALID_ERROR = "This entry can't be logged as Cy wrote it."
const NO_RETRY_LINE = "Trying again won't help. Ask Cy again."

// The action's answers that another press can change. FUTURE_ENTRY_ERROR is
// one: the day arrives. Anything else it names is wrong with the proposal.
const PASSING_ERRORS: readonly unknown[] = [
  'Too many requests',
  'Unauthorized',
  FUTURE_ENTRY_ERROR,
  NOTHING_SAVED,
]

/** The action's own sentence when it gave one; a plain line for a field-error map. */
function errorText(error: unknown): string {
  return typeof error === 'string' && error !== '' ? error : INVALID_ERROR
}

export function MeasureProposalCard({
  proposal,
  append,
}: MeasureProposalCardProps): React.JSX.Element {
  const { measureId, measureName, value, unit, date, amount } = proposal
  const [state, setState] = React.useState<CardState>('pending')
  const [reason, setReason] = React.useState('')
  const [denyByKeyboard, setDenyByKeyboard] = React.useState(false)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  const confirmRef = React.useRef<HTMLButtonElement>(null)
  const retryRef = React.useRef<HTMLButtonElement>(null)
  // What took the buttons' place: a badge, the refusal or the "couldn't tell".
  const outcomeRef = React.useRef<HTMLElement | null>(null)
  const setOutcome = React.useCallback((node: HTMLElement | null) => {
    outcomeRef.current = node
  }, [])
  // Set by a press made with focus in the card.
  const focusOwedRef = React.useRef(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [refused, setRefused] = React.useState(false)

  async function handleConfirm(): Promise<void> {
    // Read before the buttons are disabled, which drops focus to the body.
    if (cardRef.current?.contains(document.activeElement)) focusOwedRef.current = true
    setSubmitting(true)
    let result: Awaited<ReturnType<typeof logMeasureEntry>>
    try {
      result = await logMeasureEntry({
        measureId,
        value,
        ...(unit !== undefined && { unit }),
        date,
        source: 'cy',
      })
    } catch (error) {
      // Signed out or an older build (cybond-specs#49): the shared notice says
      // what to do and the proposal stays open, since a retry here fails again.
      // After any other, no answer came: a second log could store it twice.
      noticeActionError(error)
      if (mayBeStored(error)) setState('unsure')
      return
    } finally {
      setSubmitting(false)
    }
    if ('error' in result) {
      if (result.error === ENTRY_SAVE_FAILED) {
        setState('unsure')
        return
      }
      const forGood = !PASSING_ERRORS.includes(result.error)
      setRefused(forGood)
      const text = errorText(result.error)
      setError(forGood ? `${text.replace(/\.$/, '')}. ${NO_RETRY_LINE}` : text)
      setState('error')
      return
    }
    setError(null)
    setState('confirmed')
    append?.({ role: 'user', content: confirmedLine(measureCardSummary(proposal, true)) })
  }

  const confirm = useTrackedSave(handleConfirm)

  function handleDenyClick(event: React.MouseEvent): void {
    // A keyboard's click counts no presses.
    setDenyByKeyboard(event.detail === 0)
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
    append?.({
      role: 'user',
      content: denyLine(measureCardSummary(proposal, false), reason),
      reason,
    })
  }

  // Once the answer is in, hand back the focus the press lost, unless the
  // person has moved it somewhere else since.
  React.useEffect(() => {
    if (submitting || !focusOwedRef.current) return
    focusOwedRef.current = false
    if (document.activeElement !== document.body) return
    // Retry comes first: its refusal is an alert, read out without the focus.
    focusInPlace(retryRef.current ?? outcomeRef.current ?? confirmRef.current)
  }, [state, submitting])

  const summary = `Log ${amount} for ${measureName}`
  const showActions = state === 'pending' || state === 'denying'

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4">
        <div ref={cardRef}>
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <p className="text-card-foreground text-sm font-medium break-words">{measureName}</p>
              <p className="text-card-foreground mt-0.5 text-sm">{amount}</p>
              <p className="text-muted-foreground mt-0.5 text-xs">{formatLocalDate(date)}</p>
            </div>

            {showActions ? (
              <div className="flex shrink-0 items-center gap-3">
                <Button
                  ref={confirmRef}
                  variant="ghost"
                  size="icon"
                  aria-label={`Confirm: ${summary}`}
                  onClick={confirm}
                  disabled={submitting}
                  className={CONFIRM_BUTTON_CLASS}
                >
                  <Check className="h-4 w-4" />
                </Button>
                <Button
                  ref={denyRef}
                  variant="ghost"
                  size="icon"
                  aria-label={`Deny: ${summary}`}
                  onClick={handleDenyClick}
                  disabled={submitting}
                  className={DENY_BUTTON_CLASS}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ) : state === 'confirmed' ? (
              // The wrapper takes the focus: a focused Badge draws a ring.
              <div ref={setOutcome} tabIndex={-1} className="flex shrink-0 outline-none">
                <Badge variant="outline" className={ACCEPTED_BADGE_CLASS}>
                  Logged
                </Badge>
              </div>
            ) : state === 'denied' ? (
              <div ref={setOutcome} tabIndex={-1} className="flex shrink-0 outline-none">
                <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
                  Declined
                </Badge>
              </div>
            ) : refused || state === 'unsure' ? null : (
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                aria-label="Retry"
                onClick={confirm}
                disabled={submitting}
                className="shrink-0"
              >
                Retry
              </Button>
            )}
          </div>

          {state === 'error' && (
            <p
              ref={setOutcome}
              role="alert"
              tabIndex={-1}
              className="text-destructive-text mt-2 text-sm outline-none"
            >
              {error}
            </p>
          )}

          {state === 'unsure' && (
            <div ref={setOutcome} tabIndex={-1} className="mt-2 outline-none">
              <UnsureLog />
            </div>
          )}

          {state === 'denying' && (
            <DenyReasonForm
              takesFocus={denyByKeyboard}
              disabled={submitting}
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
