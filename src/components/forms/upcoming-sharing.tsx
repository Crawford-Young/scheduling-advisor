'use client'
import * as React from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { reportBoundaryError, sendClientError } from '@/lib/client-error'
import { fetchOpenedCount, type OpenedCountAsk } from '@/lib/opened-count'
import type { UpcomingSharing } from '@/lib/schemas/upcoming-sharing'
import type { Visibility } from '@/lib/schemas/visibility'
import type { OpenedParts } from '@/lib/sharing-strictness'
import { Label, RadioGroup, RadioGroupItem } from '@/lib/ui'
import { NEW_SESSIONS_LINE, upcomingSharingQuestion } from '@/lib/upcoming-sharing-line'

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
  /** What the sessions it would open are counted with; without it the question names no number. */
  readonly ask?: OpenedCountAsk
}

export interface UpcomingSharingAsked {
  /** The question while its number is still out, for the room it will take; else null. */
  readonly awaited: string | null
  /** The question in words, or null when there is nothing to ask. */
  readonly question: string | null
  /** What to send with the save; undefined when nothing was asked. */
  readonly answer: UpcomingSharing | undefined
  readonly onAnswer: (answer: UpcomingSharing) => void
  /** It is about one session alone. */
  readonly one: boolean
}

const DEFAULT_ANSWER: UpcomingSharing = 'keep'
/** Two digits, as most numbers of upcoming sessions have. */
const AWAITED_COUNT = 99

/** Something settled for one question, told apart by its key. */
interface ForQuestion<T> {
  readonly key: string
  readonly value: T
}

/** What settled for the question `key`; undefined while nothing has. */
function valueFor<T>(key: string | null, settled: ForQuestion<T> | null): T | undefined {
  return settled !== null && settled.key === key ? settled.value : undefined
}

/** The count, or null when it was refused, took too long or failed. */
async function countFor(ask: OpenedCountAsk): Promise<number | null> {
  try {
    return await fetchOpenedCount(ask)
  } catch (error) {
    reportBoundaryError(error, window.location.pathname, sendClientError)
    noticeActionError(error)
    return null
  }
}

/**
 * The question about `request`, or about nothing while it is null. It stands
 * once its count has answered, unless that is zero, or could not be had: it then
 * names no number. Until it stands there is no answer to send, and the server
 * keeps the sessions as they are. An answer belongs to the parts and the count
 * it was given for: when either changes, or on a new `turn`, it is "keep" again.
 */
export function useUpcomingSharing(
  request: UpcomingSharingRequest | null,
  turn = 0,
): UpcomingSharingAsked {
  const { opened, ask } = request ?? {}
  const key = request === null ? null : JSON.stringify([turn, opened, ask])
  const [counted, setCounted] = React.useState<ForQuestion<number | null> | null>(null)
  const [answered, setAnswered] = React.useState<ForQuestion<UpcomingSharing> | null>(null)
  const startCount = React.useEffectEvent(() => (ask === undefined ? undefined : countFor(ask)))

  React.useEffect(() => {
    if (key === null) return
    let active = true
    void startCount()?.then((value) => {
      if (active) setCounted({ key, value })
    })
    return () => {
      active = false
    }
  }, [key])

  const count = ask === undefined ? null : valueFor(key, counted)
  const asks = request !== null && count !== undefined && count !== 0
  const questionFor = (shown: number | null): string | null =>
    request &&
    upcomingSharingQuestion({
      level: request.level,
      opensLevel: request.opened.visibility !== undefined,
      names: request.names,
      count: shown,
      atMost: request.ask?.changesRule === true,
    })
  return {
    question: asks ? questionFor(count) : null,
    awaited: count === undefined ? questionFor(AWAITED_COUNT) : null,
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

/**
 * The room of the two answers and the line under them while the number is still
 * out, so that the buttons below stay where they are: two 44px rows and a 20px
 * line.
 */
export function UpcomingSharingSpace({
  sharing: { awaited },
}: Pick<UpcomingSharingChoiceProps, 'sharing'>): React.JSX.Element | null {
  return awaited === null ? null : <div aria-hidden="true" className="h-27" />
}
