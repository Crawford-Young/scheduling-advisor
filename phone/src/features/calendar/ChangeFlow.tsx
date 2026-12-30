// The questions before a change, a move or a delete of an event, the sending, and the answer.
// All ask through `useChangeQuestions`. A form shows `ChangeQuestion` in its place; a move and a
// delete, which have no form, a `ChangeSheet`.

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Text, View } from 'react-native'
import { Announced } from '@/components/Announced'
import { Button } from '@/components/Button'
import { useNotAtOnce } from '@/components/useNotAtOnce'
import {
  useEventWrites,
  type ChangedElsewhere,
  type Deleted,
  type Refused,
  type Saved,
  type Unknown,
} from '@/data/event-writes'
import { announce } from '@/features/session/check-in/useCheckInForm'
import { asksFirst, deleteQuery, editRequest, type EditedEvent } from '@/pure/event-draft'
import { formatTimeRange } from '@/pure/event-time'
import { slotsOf } from '@/pure/event-form'
import { formatDayLabel } from '@/pure/days'
import { refusalText } from '@/pure/refusal-text'
import type { EventChanges, EventDetail, SeriesDeletePreview, WriteScope } from '@/pure/types'
import { unknownText } from '@/pure/unknown-text'
import { Sheet } from './Sheet'

type Scope = WriteScope['scope']

/** An event of a week, or one loaded on its own, as the person saw it. */
export interface AskedEvent extends EditedEvent {
  readonly id: string
}

/** What is asked, under way or answered. */
export type Stage =
  | { readonly name: 'scope' }
  /** Only for a change: the question before a delete says it too. */
  | { readonly name: 'fixed'; readonly scope: Scope }
  | {
      readonly name: 'delete'
      readonly scope: Scope
      readonly fixed: boolean
      /** Of a series. */
      readonly preview: SeriesDeletePreview | null
    }
  /** `asked`: the person answered a question first, so there is something on show. */
  | { readonly name: 'sending'; readonly asked: boolean }
  | { readonly name: 'changed_elsewhere'; readonly event: EventDetail }
  | { readonly name: 'refused'; readonly text: string }
  /** Only for a move: `useMove` words its answers, and asks it all anew when it is tried again. */
  | {
      readonly name: 'told'
      readonly title: string
      /** Its present time is told too. */
      readonly event: EventDetail | null
      readonly line: string | null
      readonly canRetry: boolean
    }
  /** Nobody knows whether it was written: `retry` sends the very same request. */
  | { readonly name: 'unknown'; readonly text: string }

export interface ChangeQuestions {
  /** Null while nothing is asked and after it was done. */
  readonly stage: Stage | null
  /** What `ask` was called with last: the changes, or null for a delete. */
  readonly changes: EventChanges | null
  /** Starts with a change (`changesOf`), or with null for a delete. Not while one is sent. */
  readonly ask: (event: AskedEvent, changes: EventChanges | null) => void
  readonly chooseScope: (scope: Scope) => void
  /** The yes to `fixed` and to `delete`. */
  readonly confirm: () => void
  readonly retry: () => void
  /** Drops the question or the answer. Not what is being sent: then it answers false. */
  readonly dismiss: () => boolean
}

export interface ChangeAnswers {
  /** Before a change goes out, which waits for it. It must not reject. */
  readonly beforeSend?: () => Promise<void>
  /** The next change may be asked for right here. */
  readonly onSaved?: (event: EventDetail) => void
  readonly onDeleted?: () => void
  /** Nothing was written, and the event is this now. The stage says so too. */
  readonly onChangedElsewhere?: (event: EventDetail) => void
  /** Takes the place of the `unknown` stage. */
  readonly onUnknown?: () => void
}

interface Asked {
  readonly event: AskedEvent
  readonly changes: EventChanges | null
}

/** One change at a time, through its questions to its answer. No answer comes after unmounting. */
export function useChangeQuestions(answers: ChangeAnswers): ChangeQuestions {
  const writes = useEventWrites()
  const [asked, setAsked] = useState<Asked | null>(null)
  const [stage, setStage] = useState<Stage | null>(null)
  // Refs, since two taps can come before the first one is drawn.
  const locked = useRef(false)
  const again = useRef<(() => void) | null>(null)
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = true
    return () => {
      isShown.current = false
    }
  }, [])

  /** One call at a time; kept as it is for `retry`. It gives what its answer leads to. */
  function send(hasAsked: boolean, call: () => Promise<() => void>): void {
    const run = (isAnswer: boolean): void => {
      if (locked.current) return
      locked.current = true
      setStage({ name: 'sending', asked: isAnswer })
      void call().then((answered) => {
        locked.current = false
        if (isShown.current) answered()
      })
    }
    again.current = () => run(true)
    run(hasAsked)
  }

  function end(text: string): void {
    setStage(null)
    announce(text)
  }

  function finish(
    { changes }: Asked,
    answer: Saved | Deleted | ChangedElsewhere | Refused | Unknown,
  ) {
    const action = changes === null ? 'delete' : 'edit'
    if (answer.outcome === 'saved') {
      end('Event saved')
      answers.onSaved?.(answer.event)
    } else if (answer.outcome === 'deleted') {
      end('Event deleted')
      answers.onDeleted?.()
    } else if (answer.outcome === 'changed_elsewhere') {
      setStage({ name: 'changed_elsewhere', event: answer.event })
      answers.onChangedElsewhere?.(answer.event)
    } else if (answer.outcome === 'refused') {
      setStage({ name: 'refused', text: refusalText(answer.code, action) })
    } else if (answers.onUnknown !== undefined) {
      setStage(null)
      answers.onUnknown()
    } else {
      setStage({ name: 'unknown', text: unknownText(answer.kind, action) })
    }
  }

  function write(of: Asked, scope: Scope, allowFixed: boolean, hasAsked: boolean): void {
    const { event, changes } = of
    const options = { scope, allowFixed }
    const request = changes === null ? null : editRequest(event, changes, options)
    const query = deleteQuery(event, options)
    send(hasAsked, async () => {
      if (answers.beforeSend !== undefined) await answers.beforeSend()
      const answer = await (request === null
        ? writes.remove(event.id, query)
        : writes.edit(event.id, request))
      const isFixedByNow = answer.outcome === 'refused' && answer.code === 'event_fixed'
      if (!isFixedByNow || allowFixed) return () => finish(of, answer)
      // It became fixed after the person saw it, so they are asked now.
      return () =>
        setStage(
          changes === null
            ? {
                name: 'delete',
                scope,
                fixed: true,
                preview: stage?.name === 'delete' ? stage.preview : null,
              }
            : { name: 'fixed', scope },
        )
    })
  }

  function lookUp({ event }: Asked): void {
    send(true, async () => {
      const answer = await writes.previewSeriesDelete(event.id)
      if (answer.outcome === 'loaded') {
        const { preview } = answer
        const fixed = event.fixed || preview.fixed
        return () => setStage({ name: 'delete', scope: 'series', fixed, preview })
      }
      if (answer.outcome === 'refused') {
        const text = refusalText(answer.code, 'preview')
        return () => setStage({ name: 'refused', text })
      }
      const text = unknownText(answer.kind, 'preview')
      return () => setStage({ name: 'unknown', text })
    })
  }

  function afterScope(of: Asked, scope: Scope, hasAsked: boolean): void {
    const { event, changes } = of
    if (changes === null) {
      if (scope === 'series') lookUp(of)
      else setStage({ name: 'delete', scope, fixed: event.fixed, preview: null })
    } else if (asksFirst(event, changes, scope)) setStage({ name: 'fixed', scope })
    else write(of, scope, false, hasAsked)
  }

  return {
    stage,
    changes: asked?.changes ?? null,
    ask(event, changes) {
      if (locked.current) return
      const next = { event, changes }
      setAsked(next)
      if (event.seriesId !== null) setStage({ name: 'scope' })
      else afterScope(next, 'event', false)
    },
    chooseScope(scope) {
      if (asked !== null && !locked.current) afterScope(asked, scope, true)
    },
    confirm() {
      if (asked === null || (stage?.name !== 'fixed' && stage?.name !== 'delete')) return
      write(asked, stage.scope, stage.name === 'fixed' || stage.fixed, true)
    },
    retry: () => again.current?.(),
    dismiss() {
      if (locked.current) return false
      setStage(null)
      return true
    },
  }
}

const counted = (count: number, one: string, more: string): string =>
  count === 1 ? `1 ${one}` : `${count} ${more}`

/** What "All in series" leaves, in whole sentences. */
function keptLines({ keptSessions, keptAddedEvents }: SeriesDeletePreview): readonly string[] {
  return [
    'Its sessions to come are deleted. Those that are over stay.',
    ...(keptSessions === 0
      ? []
      : [
          `${counted(keptSessions, 'session to come stays', 'sessions to come stay')}, because of a check-in or because it is fixed on its own.`,
        ]),
    ...(keptAddedEvents === 0
      ? []
      : [`${counted(keptAddedEvents, 'event', 'events')} you added to it will stay.`]),
  ]
}

export interface EventClock {
  readonly timeZone: string
  readonly use24h: boolean
}

/** "It is on Tuesday, January 5, 5:30 to 6:30 PM now." */
export function presentTimeText(
  { startAt, endAt, allDay }: Pick<EditedEvent, 'startAt' | 'endAt' | 'allDay'>,
  { timeZone, use24h }: EventClock,
): string {
  if (startAt === null) return 'It has no time now.'
  const day = formatDayLabel(slotsOf({ startAt, endAt, allDay }, timeZone).start!.day)
  const time = allDay ? 'all day' : formatTimeRange(startAt, endAt, timeZone, use24h)
  return `It is on ${day}, ${time} now.`
}

interface Choice {
  readonly label: string
  readonly look?: 'solid' | 'outline' | 'danger'
  readonly busy?: boolean
  /** Not under the second half of the tap before it. */
  readonly careful?: boolean
  readonly onPress: () => void
}

function ChoiceButton({
  look = 'outline',
  careful = false,
  onPress,
  ...rest
}: Choice): ReactElement {
  const later = useNotAtOnce(onPress)
  return <Button {...rest} size="large" look={look} onPress={careful ? later : onPress} />
}

export interface QuestionProps {
  readonly title: string
  readonly lines?: readonly string[]
  readonly choices: readonly Choice[]
}

/** A question in the place of what asked it, for the inside of a `Sheet`. */
export function Question({ title, lines = [], choices }: QuestionProps): ReactElement {
  return (
    <View className="gap-3">
      <View accessible accessibilityRole="header" accessibilityLabel={title}>
        <Announced text={title} className="font-sans-semibold text-lg text-foreground" />
      </View>
      {lines.map((line) => (
        <Text key={line} className="font-sans text-base text-foreground">
          {line}
        </Text>
      ))}
      <View className="gap-2.5 pt-2">
        {choices.map((choice) => (
          <ChoiceButton key={choice.label} {...choice} />
        ))}
      </View>
    </View>
  )
}

export interface ChangeQuestionProps extends EventClock {
  readonly questions: ChangeQuestions
  /** "Cancel" and "Close". Without it they only drop the question. */
  readonly onCancel?: () => void
}

/** The stage in words, with its answers. Nothing while there is none to show. */
export function ChangeQuestion(props: ChangeQuestionProps): ReactElement | null {
  const { questions, onCancel, ...clock } = props
  const { stage, changes, chooseScope, confirm, retry, dismiss } = questions
  if (stage === null) return null
  const leave = onCancel ?? dismiss
  const cancel = { label: 'Cancel', onPress: leave }
  const close = { label: 'Close', onPress: leave }
  const isDelete = changes === null

  const words = (): QuestionProps => {
    switch (stage.name) {
      case 'scope':
        return {
          title: `${isDelete ? 'Delete' : 'Change'} this event or all in the series?`,
          choices: [
            { label: 'This event', careful: true, onPress: () => chooseScope('event') },
            { label: 'All in series', careful: true, onPress: () => chooseScope('series') },
            cancel,
          ],
        }
      case 'fixed':
        return {
          title: 'This event is fixed. Change it anyway?',
          choices: [{ label: 'Change it', look: 'solid', careful: true, onPress: confirm }, cancel],
        }
      case 'delete': {
        const what = stage.scope === 'series' ? 'all in the series' : 'this event'
        const thing = stage.preview?.fixed ? 'series' : 'event'
        return {
          title: stage.fixed ? `This ${thing} is fixed. Delete ${what} anyway?` : `Delete ${what}?`,
          lines: stage.preview === null ? ["It can't be brought back."] : keptLines(stage.preview),
          choices: [
            {
              label: stage.scope === 'series' ? 'Delete all in series' : 'Delete event',
              look: 'danger',
              careful: true,
              onPress: confirm,
            },
            cancel,
          ],
        }
      }
      case 'sending':
        return {
          title: 'One moment',
          choices: [{ label: 'Sending…', look: 'solid', busy: true, onPress: retry }],
        }
      case 'changed_elsewhere':
        return {
          title: 'This event was changed somewhere else',
          lines: [
            presentTimeText(stage.event, clock),
            isDelete ? 'It was not deleted.' : 'Your change was not saved.',
          ],
          choices: [close],
        }
      case 'refused':
        return { title: stage.text, choices: [close] }
      case 'told':
        return {
          title: stage.title,
          lines: [
            ...(stage.event === null ? [] : [presentTimeText(stage.event, clock)]),
            ...(stage.line === null ? [] : [stage.line]),
          ],
          choices: stage.canRetry
            ? [{ label: 'Try again', look: 'solid', onPress: retry }, close]
            : [close],
        }
      case 'unknown':
        return {
          title: stage.text,
          choices: [{ label: 'Try again', look: 'solid', onPress: retry }, close],
        }
    }
  }
  // A new question is a new one for `careful` too.
  return <Question key={stage.name} {...words()} />
}

/** Whether there is something to ask or to say: not for a change that is sent without a question. */
export function isOnShow(stage: Stage | null): boolean {
  return stage !== null && (stage.name !== 'sending' || stage.asked)
}

export interface ChangeSheetProps extends EventClock {
  readonly questions: ChangeQuestions
  /** Cancelled, or closed after an answer that saved nothing: the event is where it was. */
  readonly onCancel: () => void
}

/** A change that has no form of its own. In a `SheetHost`, while it `isOnShow`. */
export function ChangeSheet({ questions, onCancel, ...clock }: ChangeSheetProps): ReactElement {
  const leave = (): void => {
    if (questions.stage?.name !== 'sending') onCancel()
  }
  return (
    <Sheet onClose={leave}>
      <ChangeQuestion {...clock} questions={questions} onCancel={onCancel} />
    </Sheet>
  )
}
