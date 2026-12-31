'use client'
import * as React from 'react'
import { Check, TriangleAlert, X } from 'lucide-react'
import { Badge, Button, Card, CardContent } from '@/lib/ui'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { useCardSaveState, useTrackedSave } from '@/components/chat/card-saves'
import { NOTICED, noticeUnconfirmed, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { EARLIER_TRY_REFUSED } from '@/components/forms/create-once'
import { confirmedLine, denyLine } from '@/lib/chat/card-signal'
import type { CardOutcome } from '@/lib/chat/pending-proposals'
import { cn } from '@/lib/utils'
import { DenyReasonForm } from '@/components/chat/deny-reason-form'

/**
 * Shape of a message appended to the chat transcript from an approval card.
 * With the ai@7 client stack there is no `append` helper on `useChat`; the
 * surface wraps `sendMessage`, and every card-driven line is a user turn
 * ([CONFIRMED]/[DENY]/[CONFIRM]).
 */
export interface ChatAppendMessage {
  readonly role: 'user'
  readonly content: string
  /** What the person typed on a declined card, as `content` also quotes it. */
  readonly reason?: string
}

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied' | 'error'

const SAVING_TEXT = 'Saving…'
const INVALID_TEXT = "This can't be added as Cy wrote it, so trying again won't help. Ask Cy again."

interface ProposalWritten<T> {
  readonly data: T
}

interface ProposalNotWritten {
  readonly error: unknown
}

/** What the calendar write answered: the server actions' own shape. */
export type ProposalWriteResult<T> = ProposalWritten<T> | ProposalNotWritten

export interface ProposalCardShellProps<T> {
  /** Names the proposal in the Confirm and Deny labels. */
  readonly title: string
  /** Names it in every line the card sends (cybond-specs#52). */
  readonly summary: string
  /** What is proposed, beside the actions. */
  readonly heading: React.ReactNode
  /** Full width, under the warning. */
  readonly children?: React.ReactNode
  /** The calendar is still being read: no ✓, so nothing is added unchecked. */
  readonly checking: boolean
  readonly checkingText: string
  /** The fixed events it overlaps, in words; null when there are none. */
  readonly overlapWarning: string | null
  readonly failureText: string
  /** Set on a card decided before its chat was left and opened again. */
  readonly outcome?: CardOutcome
  /** Names the card, so one drawn again follows its save. */
  readonly cardKey?: string
  /**
   * Read as Confirm is pressed: why this can never be added, in words, or null.
   * A refusal takes Confirm away and leaves Deny.
   */
  readonly refusal?: () => string | null
  /** The write. Confirm and Retry call the same one. */
  readonly write: () => Promise<ProposalWriteResult<T>>
  readonly onConfirmed: (data: T) => void
  readonly onDenied: (reason: string) => void
  readonly append?: (message: ChatAppendMessage) => void
}

/**
 * The approval card's states and controls, shared by the event and the habit
 * proposal: Confirm, Deny with a reason, Retry, and the fixed-event warning
 * with "Add anyway" (cybond-specs#9). A failed lookup shows ✓ and no warning,
 * so approval is never blocked.
 */
export function ProposalCardShell<T>({
  title,
  summary,
  heading,
  children,
  checking,
  checkingText,
  overlapWarning,
  failureText,
  outcome,
  cardKey,
  refusal,
  write,
  onConfirmed,
  onDenied,
  append,
}: ProposalCardShellProps<T>): React.JSX.Element {
  const [choice, setState] = React.useState<CardState>(outcome ?? 'pending')
  const [reason, setReason] = React.useState('')
  const [denyByKeyboard, setDenyByKeyboard] = React.useState(false)
  const { save, update: updateSave, elsewhere } = useCardSaveState(cardKey, { keepSaved: false })
  const { saving: submitting = false, saved, failure } = save
  const refusedForGood = failure?.refused !== undefined
  // Drawn again, a card whose save failed is offered as before, its message under
  // it; the Retry is for the drawing that pressed.
  const failedHere = failure !== undefined && (refusedForGood || !elsewhere)
  const state: CardState = saved ? 'confirmed' : failedHere ? 'error' : choice
  const savingElsewhere = submitting && elsewhere
  const [overlapDismissed, setOverlapDismissed] = React.useState(false)
  const [refused, setRefused] = React.useState<string | null>(null)
  const cardRef = React.useRef<HTMLDivElement>(null)
  const confirmRef = React.useRef<HTMLButtonElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  // The answer's text ("Added", "Declined" or the failure): only one is ever drawn.
  const outcomeRef = React.useRef<HTMLDivElement>(null)
  // Set by a press made with focus in the card: where focus goes if there is no outcome.
  const focusOwedRef = React.useRef<React.RefObject<HTMLButtonElement | null> | null>(null)

  /** Call before the state changes: disabling or unmounting the button drops focus to the body. */
  function oweFocus(fallback: React.RefObject<HTMLButtonElement | null>): void {
    if (cardRef.current?.contains(document.activeElement)) focusOwedRef.current = fallback
  }

  async function handleConfirm(): Promise<void> {
    const refusedNow = refusal?.() ?? null
    if (refusedNow !== null) {
      setRefused(refusedNow)
      return
    }
    oweFocus(confirmRef)
    // Drawn again, the old failure goes: this is a save like any other.
    updateSave({ saving: true, ...(elsewhere && { failure: undefined }) })
    let result: ProposalWriteResult<T>
    try {
      result = await write()
    } catch (error) {
      // Signed out or an older build (cybond-specs#49): the shared notice says
      // what to do and the proposal stays open, since a retry here fails again.
      if (noticeUnconfirmed(error) === NOTICED) return
      // No answer: it may be stored. Retry sends the same id.
      updateSave({ unanswered: true, failure: { text: UNCONFIRMED_NOTICE } })
      return
    } finally {
      updateSave({ saving: false })
    }
    if ('error' in result) {
      // A map of field errors: the action will answer the same every time.
      const invalid = typeof result.error === 'object' && result.error !== null
      // After a press with no answer, a refusal can't say nothing was added.
      const text = save.unanswered ? EARLIER_TRY_REFUSED : failureText
      updateSave({
        failure: invalid ? { text: INVALID_TEXT, refused: 'invalid' } : { text },
      })
      return
    }
    updateSave({ saved: true, data: result.data, failure: undefined })
    append?.({ role: 'user', content: confirmedLine(summary) })
    onConfirmed(result.data)
  }

  const confirm = useTrackedSave(handleConfirm)

  // Saved by a press on an earlier drawing: this one's host hears it too.
  const toldRef = React.useRef(false)
  React.useEffect(() => {
    if (!saved || !elsewhere || toldRef.current) return
    toldRef.current = true
    onConfirmed(save.data as T)
  }, [saved, elsewhere, save.data, onConfirmed])

  function handleDenyClick(event: React.MouseEvent): void {
    // A keyboard's click counts no presses.
    setDenyByKeyboard(event.detail === 0)
    setState('denying')
  }

  function handleCancel(): void {
    oweFocus(denyRef)
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    oweFocus(denyRef)
    setState('denied')
    append?.({ role: 'user', content: denyLine(summary, reason), reason })
    onDenied(reason)
  }

  const showActions = state === 'pending' || state === 'denying'
  // Nothing to warn of or to check while a save is out.
  const offering = showActions && !savingElsewhere
  const warning = offering && !overlapDismissed ? overlapWarning : null
  // The first render reads false, so the status region mounts EMPTY and the
  // "Checking your day…" text is a later insertion into it: a live region
  // mounted with its text already in it is not announced.
  const checkingAnnounced = React.useDeferredValue(checking, false)
  const statusText = warning ?? (offering && checking && checkingAnnounced ? checkingText : null)

  // Focus is deliberately NOT moved when the warning arrives. ✓ is never on
  // screen before it (loading shows no ✓, the lookup runs once, a failed lookup
  // never warns), so the only action that can hold focus is ✗ Deny, which stays
  // mounted: nothing is lost, and moving focus would turn an Enter meant for
  // Deny into "Add anyway". The status region announces the warning, and "Add
  // anyway" is the next Tab stop after Deny.

  // "Add anyway" unmounts itself; hand focus to the Confirm button it reveals.
  React.useEffect(() => {
    if (overlapDismissed) confirmRef.current?.focus()
  }, [overlapDismissed])

  // A refusal unmounts the Confirm button just pressed; hand focus to Deny.
  React.useEffect(() => {
    if (refused !== null) denyRef.current?.focus()
  }, [refused])

  // Once the answer is in, hand back the focus the press lost, unless the
  // person has moved it somewhere else since.
  React.useEffect(() => {
    if (submitting || focusOwedRef.current === null) return
    const target = outcomeRef.current ?? focusOwedRef.current.current
    focusOwedRef.current = null
    if (document.activeElement === document.body) target?.focus()
  }, [state, submitting])

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4 max-[20rem]:px-2">
        <div ref={cardRef}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-[min(7rem,100%)] flex-1">{heading}</div>

            {savingElsewhere ? (
              <p role="status" className="text-muted-foreground shrink-0 text-sm">
                {SAVING_TEXT}
              </p>
            ) : showActions ? (
              <div className="flex shrink-0 flex-wrap items-center gap-3 max-[20rem]:shrink">
                {!checking && warning === null && refused === null && (
                  <Button
                    ref={confirmRef}
                    variant="ghost"
                    size="icon"
                    aria-label={`Confirm: ${title}`}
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
                  aria-label={`Deny: ${title}`}
                  onClick={handleDenyClick}
                  disabled={submitting}
                  className={DENY_BUTTON_CLASS}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ) : state === 'confirmed' || state === 'denied' ? (
              // The wrapper takes the focus: a focused Badge draws a ring.
              <div ref={outcomeRef} tabIndex={-1} className="shrink-0 outline-none">
                <Badge
                  variant="outline"
                  className={state === 'confirmed' ? ACCEPTED_BADGE_CLASS : DECLINED_BADGE_CLASS}
                >
                  {state === 'confirmed' ? 'Added' : 'Declined'}
                </Badge>
              </div>
            ) : refusedForGood ? null : (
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

          {/* The card's ONE status region ("Checking your day…", then the warning).
            Always mounted (and never display:none) so it is a live region before
            any text arrives; the text sits in a span keyed by it, so each new
            message is a new node and is announced. Empty, it has no height. */}
          <div className={cn('flex flex-wrap items-center gap-2', statusText !== null && 'mt-3')}>
            {warning !== null && (
              <TriangleAlert className="text-foreground h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <p
              role="status"
              data-testid="fixed-warning"
              className="text-foreground min-w-0 flex-1 text-xs"
            >
              {statusText !== null && (
                <span
                  key={statusText}
                  className={warning === null ? 'text-muted-foreground' : undefined}
                >
                  {statusText}
                </span>
              )}
            </p>
            {warning !== null && (
              <Button variant="outline" size="sm" onClick={() => setOverlapDismissed(true)}>
                Add anyway
              </Button>
            )}
          </div>

          {children && <div className="mt-3">{children}</div>}

          {showActions && refused !== null && (
            <p role="alert" className="text-destructive-text mt-2 text-sm">
              {refused}
            </p>
          )}

          {failure !== undefined && !saved && !submitting && !failedHere && (
            <p role="alert" className="text-destructive-text mt-2 text-sm">
              {failure.text}
            </p>
          )}

          {state === 'error' && (
            <div
              ref={outcomeRef}
              role="alert"
              tabIndex={-1}
              className="text-destructive-text mt-2 text-sm outline-none"
            >
              {failure?.text}
            </div>
          )}

          {state === 'denying' && (
            <DenyReasonForm
              takesFocus={denyByKeyboard}
              reason={reason}
              onReasonChange={setReason}
              onCancel={handleCancel}
              onSend={handleSend}
              disabled={submitting}
            />
          )}
        </div>
      </CardContent>
    </Card>
  )
}
