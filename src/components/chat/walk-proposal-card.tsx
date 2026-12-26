'use client'
import * as React from 'react'
import Link from 'next/link'
import { Check, X } from 'lucide-react'
import { useCardSaveState, useTrackedSave } from '@/components/chat/card-saves'
import type { ChatAppendMessage } from '@/components/chat/event-proposal-card'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { noticeActionError } from '@/lib/action-error-notice'
import { confirmedLine, denyLine } from '@/lib/chat/card-signal'
import type { CardFailure } from '@/lib/chat/card-saves-state'
import type { CardOutcome } from '@/lib/chat/pending-proposals'
import { Badge, Button, Card, CardContent, Input } from '@/lib/ui'

// The card of a walk-through (cybond-specs#5, #2): what the check-in card and
// the plan change card share. Showing it writes nothing. The ONE write is
// `save`, called here when the person presses Confirm. Every field renders as
// text: no model-written markup reaches the DOM.

interface WalkCardSaved {
  readonly data: unknown
}

interface WalkCardFailed {
  readonly error: unknown
  /** Set when trying again can't help. */
  readonly refused?: 'gone' | 'changed'
}

/** What a walk card's own action answers. */
export type WalkCardSave = WalkCardSaved | WalkCardFailed

/** What a chat gives either walk card, whatever it proposes. */
export interface WalkCardProps {
  readonly append?: (message: ChatAppendMessage) => void
  /** Set on a card decided before its chat was left and opened again. */
  readonly outcome?: CardOutcome
  readonly onDecided?: (outcome: CardOutcome) => void
  /** Names the card, so one drawn again follows its save. */
  readonly cardKey?: string
  /** Its session has a check-in now, so there is nothing left to confirm. */
  readonly checkedIn?: boolean
}

interface WalkProposalCardProps extends WalkCardProps {
  readonly eventId: string
  readonly heading: string
  readonly routeName?: string
  /** What it proposes, and what it says once that is saved. */
  readonly summary: string
  readonly savedSummary: string
  /** Said for a failure the action has no sentence for. */
  readonly genericError: string
  readonly save: () => Promise<WalkCardSave>
  /** What would be saved. */
  readonly children: React.ReactNode
}

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied' | 'error'

/** A press that takes its own button away or disables it. */
interface Press {
  /** Whether focus was in the card: only then is there one to give back. */
  readonly hadFocus: boolean
  /** The button to return to when the press led nowhere new. */
  readonly back: React.RefObject<HTMLButtonElement | null>
}

export function WalkProposalCard({
  eventId,
  heading,
  routeName,
  summary,
  savedSummary,
  genericError,
  save: saveProposal,
  children,
  append,
  outcome,
  onDecided,
  cardKey,
  checkedIn = false,
}: WalkProposalCardProps): React.JSX.Element {
  const [choice, setState] = React.useState<CardState>(outcome ?? 'pending')
  const [reason, setReason] = React.useState('')
  const { save, update: updateSave, elsewhere } = useCardSaveState(cardKey)
  const submitting = save.saving ?? false
  const error: CardFailure | null = save.failure ?? null
  // As on the other cards: drawn again, a failure that can be retried leaves
  // Confirm and Deny with its message.
  const failedHere = error !== null && (error.refused !== undefined || !elsewhere)
  const state: CardState = save.saved ? 'confirmed' : failedHere ? 'error' : choice
  const savingElsewhere = submitting && elsewhere
  const confirmable = !checkedIn || submitting
  const cardRef = React.useRef<HTMLDivElement>(null)
  const confirmRef = React.useRef<HTMLButtonElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  const retryRef = React.useRef<HTMLButtonElement>(null)
  const declinedRef = React.useRef<HTMLDivElement>(null)
  const messageRef = React.useRef<HTMLParagraphElement>(null)
  const sessionLink = React.useRef<HTMLAnchorElement>(null)
  const pressRef = React.useRef<Press | null>(null)
  const linksSession = state === 'confirmed' || error?.refused === 'changed'

  /** Call before the state changes: that is what drops focus to the body. */
  function notePress(back: Press['back']): void {
    pressRef.current = {
      hadFocus: cardRef.current?.contains(document.activeElement) ?? false,
      back,
    }
  }

  // The pressed button is gone or was disabled, which leaves keyboard focus
  // nowhere: it goes to what is next. Someone already elsewhere keeps theirs.
  React.useEffect(() => {
    const press = pressRef.current
    if (submitting || press === null) return
    pressRef.current = null
    if (document.activeElement !== document.body) return
    if (linksSession) sessionLink.current?.focus()
    else if (press.hadFocus) {
      const next =
        declinedRef.current ?? retryRef.current ?? messageRef.current ?? press.back.current
      next?.focus()
    }
  }, [state, submitting, linksSession])

  async function handleConfirm(): Promise<void> {
    notePress(confirmRef)
    // Drawn again, the old failure goes: this is a save like any other.
    updateSave({ saving: true, ...(elsewhere && { failure: undefined }) })
    let result: WalkCardSave
    try {
      result = await saveProposal()
    } catch (error) {
      // Signed out or an older build (cybond-specs#49): the shared notice says
      // what to do and the proposal stays open, since a retry here fails again.
      if (noticeActionError(error)) return
      result = { error: genericError }
    } finally {
      updateSave({ saving: false })
    }
    if ('error' in result) {
      const { error, refused } = result
      // The action's own sentence when it gave one; a plain line for a field-error map.
      const text = typeof error === 'string' && error !== '' ? error : genericError
      updateSave({ failure: { text, ...(refused !== undefined && { refused }) } })
      return
    }
    onDecided?.('confirmed')
    updateSave({ saved: true, failure: undefined })
    append?.({ role: 'user', content: confirmedLine(savedSummary) })
  }

  const confirm = useTrackedSave(handleConfirm)

  function handleCancel(): void {
    notePress(denyRef)
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    notePress(denyRef)
    onDecided?.('denied')
    setState('denied')
    append?.({ role: 'user', content: denyLine(summary, reason), reason })
  }

  const showActions = state === 'pending' || state === 'denying'

  return (
    <Card className="shadow-sm">
      <CardContent ref={cardRef} className="pt-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-card-foreground text-sm font-medium break-words">{heading}</p>
            {routeName !== undefined && (
              <p className="text-muted-foreground mt-0.5 text-xs break-words">{routeName}</p>
            )}
          </div>

          <div className="flex shrink-0">
            {/* Always there, so a screen reader hears the save land in it. */}
            <div role="status" className="flex">
              {state === 'confirmed' && (
                <Badge variant="outline" className={ACCEPTED_BADGE_CLASS}>
                  Saved
                </Badge>
              )}
            </div>
            {savingElsewhere && <p className="text-muted-foreground text-sm">Saving…</p>}
            {showActions && !savingElsewhere && (
              <div className="flex items-center gap-3">
                {confirmable && (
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
                )}
                <Button
                  ref={denyRef}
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
            )}
            {state === 'denied' && (
              // The wrapper takes the focus: a focused Badge draws a ring.
              <div ref={declinedRef} tabIndex={-1} className="outline-none">
                <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
                  Declined
                </Badge>
              </div>
            )}
            {state === 'error' && error?.refused === undefined && confirmable && (
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                aria-label="Retry"
                onClick={confirm}
                disabled={submitting}
              >
                Retry
              </Button>
            )}
          </div>
        </div>

        {children}

        {error !== null && !savingElsewhere && (
          <p
            ref={messageRef}
            role="alert"
            tabIndex={-1}
            className="text-destructive-text mt-2 text-sm outline-none"
          >
            {error.text}
          </p>
        )}

        {linksSession && (
          <Button asChild variant="outline" size="sm" className="mt-2">
            <Link ref={sessionLink} href={`/sessions/${eventId}`}>
              Open the session
            </Link>
          </Button>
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
