'use client'
import * as React from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import type { UpcomingSharing } from '@/lib/schemas/upcoming-sharing'
import type { Visibility } from '@/lib/schemas/visibility'
import type { OpenedParts } from '@/lib/sharing-strictness'
import { Label, RadioGroup, RadioGroupItem } from '@/lib/ui'
import { NEW_SESSIONS_LINE, upcomingSharingQuestion } from '@/lib/upcoming-sharing-line'
import type { OpenedCountResult } from '@/server/core/series-opened-count'

// What a series save that shares more does with the upcoming sessions: asked by
// the series form beside Save, and by "This event / All in series"
// (docs/agents/series-and-habits.md).

/** What a save opens, as the question about it needs it. */
export interface UpcomingSharingRequest {
  readonly opened: OpenedParts
  /** The series' level once saved. */
  readonly level: Visibility
  /** The shares it switches on, in words (`openedPartNames`). */
  readonly names: readonly string[]
  /** Counts the sessions it would open; without it the question names no number. */
  readonly count?: () => Promise<OpenedCountResult>
}

export interface UpcomingSharingAsked {
  /** The question in words, or null when there is nothing to ask. */
  readonly question: string | null
  /** What to send with the save; undefined when nothing was asked. */
  readonly answer: UpcomingSharing | undefined
  readonly onAnswer: (answer: UpcomingSharing) => void
  /** It is about one session alone. */
  readonly one: boolean
}

const DEFAULT_ANSWER: UpcomingSharing = 'keep'

/** Something settled for one question, told apart by its key. */
interface ForQuestion<T> {
  readonly key: string
  readonly value: T
}

function valueFor<T>(key: string | null, settled: ForQuestion<T> | null): T | null {
  return settled !== null && settled.key === key ? settled.value : null
}

/**
 * The question about `request`, or about nothing while it is null. It stands
 * at once, takes its number when the count answers, and goes when that is zero;
 * a count that is slow, refused or failing leaves it without one. An answer
 * belongs to the parts it was given for: when other parts open, or on a new
 * `turn`, it is "keep" again.
 */
export function useUpcomingSharing(
  request: UpcomingSharingRequest | null,
  turn = 0,
): UpcomingSharingAsked {
  const key = request === null ? null : JSON.stringify([turn, request.opened])
  const [counted, setCounted] = React.useState<ForQuestion<number> | null>(null)
  const [answered, setAnswered] = React.useState<ForQuestion<UpcomingSharing> | null>(null)
  const startCount = React.useEffectEvent(async () => request?.count?.())

  React.useEffect(() => {
    if (key === null) return
    let active = true
    startCount()
      .then((result) => {
        // A refused count was answered for by the action: nothing to report.
        if (!active || result === undefined || 'error' in result) return
        setCounted({ key, value: result.data.count })
      })
      .catch((error: unknown) => {
        reportBoundaryError(error, window.location.pathname, sendClientError)
        noticeActionError(error)
      })
    return () => {
      active = false
    }
  }, [key])

  const count = valueFor(key, counted)
  const asks = request !== null && key !== null && count !== 0
  return {
    question: asks
      ? upcomingSharingQuestion({
          level: request.level,
          opensLevel: request.opened.visibility !== undefined,
          names: request.names,
          count,
        })
      : null,
    answer: asks ? (valueFor(key, answered) ?? DEFAULT_ANSWER) : undefined,
    onAnswer: (value) => {
      if (key !== null) setAnswered({ key, value })
    },
    one: count === 1,
  }
}

export interface UpcomingSharingChoiceProps {
  readonly sharing: UpcomingSharingAsked
  /** The id of the element that holds the question. */
  readonly labelledBy: string
  /** The event it is asked from is one of the sessions kept. */
  readonly includesThis?: boolean
}

/** The two answers, "keep" first; nothing while nothing is asked. */
export function UpcomingSharingChoice({
  sharing: { answer, onAnswer, one },
  labelledBy,
  includesThis = false,
}: UpcomingSharingChoiceProps): React.JSX.Element | null {
  const id = React.useId()
  if (answer === undefined) return null
  const them = includesThis ? 'Keep them as they are, this event too' : 'Keep them as they are'
  return (
    <div className="text-foreground text-left text-sm">
      <RadioGroup
        aria-labelledby={labelledBy}
        className="gap-0"
        value={answer}
        onValueChange={(value) => onAnswer(value === 'share' ? 'share' : 'keep')}
      >
        <div className="flex items-center gap-3">
          <RadioGroupItem id={`${id}-keep`} value="keep" />
          <Label htmlFor={`${id}-keep`} className="flex min-h-11 flex-1 items-center">
            {one ? 'Keep it as it is' : them}
          </Label>
        </div>
        <div className="flex items-center gap-3">
          <RadioGroupItem id={`${id}-share`} value="share" />
          <Label htmlFor={`${id}-share`} className="flex min-h-11 flex-1 items-center">
            {one ? 'Share it too' : 'Share them too'}
          </Label>
        </div>
      </RadioGroup>
      <p className="text-muted-foreground">{NEW_SESSIONS_LINE}</p>
    </div>
  )
}
