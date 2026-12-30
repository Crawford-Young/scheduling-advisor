// One event at a time is dragged to another time. This keeps what is known of that move, from the
// questions before it until the person knows how it ended.

import { focusManager, onlineManager } from '@tanstack/react-query'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useData } from '@/data/DataProvider'
import { useEventWrites } from '@/data/event-writes'
import { localDateOf } from '@/pure/days'
import type { EventTime } from '@/pure/event-times'
import { judgeMove, type Move } from '@/pure/move'
import { refusalText } from '@/pure/refusal-text'
import type { ScheduleEvent } from '@/pure/types'
import { createKeptMove } from '@/storage/kept-move'
import { useChangeQuestions, type ChangeQuestions, type Stage } from './ChangeFlow'
import type { DropEvent } from './useEventDrag'

const BUSY =
  'The move of an event is still being saved or checked, so no event can be edited or deleted now.'
const NEWS = 'There is something to read about the move of an event. Close this to see it.'

/** The answers that say it was not saved: the event is back where it was, or gone. */
const ANSWERS: readonly Stage['name'][] = ['changed_elsewhere', 'refused', 'not_saved']

type Step =
  /** With `questions`: asked, sent, or answered. */
  | { readonly name: 'asked' }
  /** No answer came, so the event is loaded again. `again`: not for the first time. */
  | { readonly name: 'checking'; readonly again: boolean }
  /** That brought no answer either. */
  | { readonly name: 'unsure' }
  | { readonly name: 'told'; readonly stage: Stage }

interface Current {
  readonly move: Move
  readonly step: Step
}

/** A move of which nobody knows whether it was saved. */
export interface UnsureMove {
  readonly title: string
  readonly isChecking: boolean
  readonly onCheck: () => void
}

export interface Moving {
  /** Until a move is over, no event can be moved, edited or deleted. */
  readonly isLocked: boolean
  /** Why not, for the details of an event. */
  readonly trouble: string | null
  readonly onDrop: DropEvent
  /** The events, with the one that is being moved where it was dropped. */
  readonly placed: (events: readonly ScheduleEvent[]) => readonly ScheduleEvent[]
  /** What is asked or told in a `ChangeSheet`. */
  readonly sheet: ChangeQuestions | null
  /** "Cancel" and "Close" of the sheet. */
  readonly onCancel: () => void
  readonly sign: 'Saving' | 'Checking' | null
  readonly unsure: UnsureMove | null
}

/** `loadedAtMs`: when the events on show were loaded. */
export function useMove(loadedAtMs: number | null): Moving {
  const { mode, store, timeZone } = useData()
  const writes = useEventWrites()
  // The demo starts afresh, and with it the event: there would be nothing true to say.
  const kept = useMemo(() => (mode === 'live' ? createKeptMove(store, mode) : null), [store, mode])
  // Undefined until what the phone keeps has been read. The ref is what is so now, for a second
  // drop or an answer that comes between two renders.
  const [current, setCurrent] = useState<Current | null | undefined>(
    kept === null ? null : undefined,
  )
  const currentRef = useRef(current)
  const isShown = useRef(false)

  const questions = useChangeQuestions({
    beforeSend: async () => kept?.save(currentRef.current!.move),
    onSaved: over,
    onUnknown: () => void check(currentRef.current!.move, false),
  })

  function go(next: Current | null): void {
    currentRef.current = next
    setCurrent(next)
  }

  function over(): void {
    go(null)
    // One that stays behind is only looked up again at the next start.
    kept?.clear().catch(() => undefined)
  }

  function begin(event: ScheduleEvent, time: EventTime): void {
    go({ move: { event, time }, step: { name: 'asked' } })
    questions.ask(event, { startAt: time.startAt, endAt: time.endAt })
  }

  async function check(move: Move, again: boolean): Promise<void> {
    go({ move, step: { name: 'checking', again } })
    const now = await writes.loadAgain(move.event)
    // What is kept has it looked up when the calendar is back.
    if (!isShown.current) return
    if (now === null) return go({ move, step: { name: 'unsure' } })
    if (now === 'gone') {
      const stage = { name: 'refused', text: refusalText('not_found', 'edit') } as const
      return go({ move, step: { name: 'told', stage } })
    }
    const verdict = judgeMove(move, now)
    if (verdict === 'saved') return over()
    const name = verdict === 'elsewhere' ? 'changed_elsewhere' : 'not_saved'
    go({ move, step: { name: 'told', stage: { name, event: now } } })
  }

  function checkAgain(): void {
    if (currentRef.current?.step.name === 'unsure') void check(currentRef.current.move, true)
  }

  /** Asks all of it anew, of the event as it was just loaded. */
  function tryAgain(): void {
    const told = currentRef.current
    if (told?.step.name !== 'told' || told.step.stage.name !== 'not_saved') return
    const { event, time } = told.move
    over()
    begin({ ...event, ...told.step.stage.event, startAt: event.startAt }, time)
  }

  const start = useEffectEvent((move: Move | null): void => {
    if (move === null) over()
    else void check(move, false)
  })
  useEffect(() => {
    isShown.current = true
    void kept?.read().then((move) => {
      if (isShown.current) start(move)
    })
    return () => {
      isShown.current = false
    }
  }, [kept])

  const isUnsure = current?.step.name === 'unsure'
  const checkByItself = useEffectEvent(checkAgain)
  useEffect(() => {
    if (!isUnsure) return
    const checkWhen = (isBack: boolean): void => {
      if (isBack) checkByItself()
    }
    const stops = [onlineManager.subscribe(checkWhen), focusManager.subscribe(checkWhen)]
    return () => stops.forEach((stop) => stop())
  }, [isUnsure])
  // Newer events mean that the server answers. They may be without this one, if it was deleted.
  useEffect(() => checkByItself(), [loadedAtMs])

  const step = current?.step
  const stage = step?.name === 'told' ? step.stage : questions.stage
  const move = stage !== null && ANSWERS.includes(stage.name) ? undefined : current?.move

  const placed = useCallback(
    (events: readonly ScheduleEvent[]): readonly ScheduleEvent[] => {
      if (move === undefined) return events
      const { event, time } = move
      const loaded = events.find(({ id }) => id === event.id) ?? event
      const localDate = localDateOf(time.startAt, timeZone)
      return [...events.filter(({ id }) => id !== event.id), { ...loaded, ...time, localDate }]
    },
    [move, timeZone],
  )

  const isSending = stage?.name === 'sending'
  const hasSheet = stage !== null && !isSending
  const isChecking = step?.name === 'checking'
  const isCheckedAgain = isChecking && step.again
  const isLocked = current !== null

  return {
    isLocked,
    trouble: isLocked ? (hasSheet ? NEWS : BUSY) : null,
    onDrop: (event, time) => {
      if (currentRef.current === null) begin(event, time)
    },
    placed,
    sheet: hasSheet ? { ...questions, stage, retry: tryAgain } : null,
    onCancel: () => {
      if (questions.dismiss()) over()
    },
    sign: isSending ? 'Saving' : isChecking && !isCheckedAgain ? 'Checking' : null,
    unsure:
      move !== undefined && (isUnsure || isCheckedAgain)
        ? { title: move.event.title, isChecking, onCheck: checkAgain }
        : null,
  }
}
