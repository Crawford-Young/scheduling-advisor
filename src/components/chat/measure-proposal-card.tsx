'use client'
import * as React from 'react'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Check, X } from 'lucide-react'
import { Badge, Button, Card, CardContent, Input } from '@/lib/ui'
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

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied' | 'error'

const GENERIC_ERROR = "Couldn't log the entry. Try again."

/** The action's own sentence when it gave one; a plain line for a field-error map. */
function errorText(error: unknown): string {
  return typeof error === 'string' && error !== '' ? error : GENERIC_ERROR
}

export function MeasureProposalCard({
  proposal,
  append,
}: MeasureProposalCardProps): React.JSX.Element {
  const { measureId, measureName, value, unit, date, amount } = proposal
  const [state, setState] = React.useState<CardState>('pending')
  const [reason, setReason] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function handleConfirm(): Promise<void> {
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
      if (noticeActionError(error)) return
      result = { error: GENERIC_ERROR }
    } finally {
      setSubmitting(false)
    }
    if ('error' in result) {
      setError(errorText(result.error))
      setState('error')
      return
    }
    setError(null)
    setState('confirmed')
    append?.({ role: 'user', content: confirmedLine(measureCardSummary(proposal, true)) })
  }

  const confirm = useTrackedSave(handleConfirm)

  function handleCancel(): void {
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    setState('denied')
    append?.({
      role: 'user',
      content: denyLine(measureCardSummary(proposal, false), reason),
      reason,
    })
  }

  const summary = `Log ${amount} for ${measureName}`
  const showActions = state === 'pending' || state === 'denying'

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-card-foreground text-sm font-medium break-words">{measureName}</p>
            <p className="text-card-foreground mt-0.5 text-sm">{amount}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">{formatLocalDate(date)}</p>
          </div>

          {showActions ? (
            <div className="flex shrink-0 items-center gap-2">
              <Button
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
                variant="ghost"
                size="icon"
                aria-label={`Deny: ${summary}`}
                onClick={() => setState('denying')}
                disabled={submitting}
                className={DENY_BUTTON_CLASS}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ) : state === 'confirmed' ? (
            <Badge variant="outline" className={ACCEPTED_BADGE_CLASS}>
              Logged
            </Badge>
          ) : state === 'denied' ? (
            <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
              Declined
            </Badge>
          ) : (
            <Button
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
          <p role="alert" className="text-destructive-text mt-2 text-xs">
            {error}
          </p>
        )}

        {state === 'denying' && (
          <div className="mt-3 space-y-2">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why not? (optional)"
              aria-label="Why not? (optional)"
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
