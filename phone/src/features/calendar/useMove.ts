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
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { createKeptMove, type SentMove } from '@/storage/kept-move'
import { useChangeQuestions, type ChangeQuestions, type Stage } from './ChangeFlow'
import type { DropEvent } from './useEventDrag'

const BUSY =
  'The move of an event is still being saved or checked, so no event can be edited or deleted now.'
const NEWS = 'There is something to read about the move of an event. Close this to see it.'

/**
 * A request can still land after its answer was given up, so one look at the old time is not enough.
 * The server gives up 30 s after a request reaches it, and this long after the sending it is done.
 */
const SERVER_DONE_MS = 31_000

const sentNow = (move: SentMove): SentMove => ({ ...move, sentAtMs: Date.now() })

/** How long until the server is done with the move, which was sent at some time before now. */
function serverBusyMs({ sentAtMs = Date.now() }: SentMove): number {
  return Math.min(Math.max(sentAtMs + SERVER_DONE_MS - Date.now(), 0), SERVER_DONE_MS)
}

type Told = Extract<Stage, { readonly name: 'told' }>

const tell = (title: string, more: Partial<Told> = {}): Told => ({
  name: 'told',
  event: null,
  line: null,
  canRetry: false,
  ...more,
  title,
})

/** What a look at the event says. After `elsewhere` nobody knows whether it was saved before. */
function toldOf({ event: { title } }: Move, now: EventDetail | 'gone', isAsBefore: boolean): Told {
  if (now === 'gone') return tell(`“${title}” is not there any more`)
  return isAsBefore
    ? tell(notSaved(title), { event: now, canRetry: true })
    : tell(changedElsewhere(title), { event: now })
}

/** The server's own answers name the event too. */
function named(stage: Stage | null, title: string): Stage | null {
  if (stage?.name === 'changed_elsewhere') {
    return tell(changedElsewhere(title), { event: stage.event, line: 'The move was not saved.' })
  }
  if (stage?.name !== 'refused') return stage
  // A refusal without a reason would only say the title again.
  return tell(notSaved(title), { line: stage.text === NO_REASON ? null : stage.text })
}

const NO_REASON = refusalText(undefined, 'edit')
const notSaved = (title: string): string => `The move of “${title}” was not saved`
const changedElsewhere = (title: string): string => `“${title}” was changed somewhere else`

type Step =
  /** With `questions`: asked, sent, or answered. */
  | { readonly name: 'asked' }
  /**
   * No answer came, so the event is loaded again. `again`: after it was unsure. `waits`: it was
   * found at its old time, and the second look comes soon.
   */
  | { readonly name: 'checking'; readonly again: boolean; readonly waits: boolean }
  /** That brought no answer either. */
  | { readonly name: 'unsure' }
  | { readonly name: 'told'; readonly stage: Told }

interface Current {
  readonly move: SentMove
  readonly step: Step
}

/** A move of which nobody knows whether it was saved. */
export interface UnsureMove {
  readonly title: string
  readonly isChecking: boolean
  readonly onCheck: () => void
}

interface LoadedEvents {
  readonly events: readonly ScheduleEvent[]
  readonly loadedAtMs: number | null
  /** All of `events` was asked for at this time or later; null when some may be older. */
  readonly freshSinceMs: number | null
}

export interface Moving {
  /** Until a move is over, no event can be moved, edited or deleted. */
  readonly isLocked: boolean
  /** Why not, for the details of an event; null also while what is kept is still read. */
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

/** `events`: those that are loaded for what is on show. */
export function useMove({ events, loadedAtMs, freshSinceMs }: LoadedEvents): Moving {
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
  /** A look that is under way may fail, though the server can be reached again by now. */
  const isWorthAnother = useRef(false)

  const questions = useChangeQuestions({
    beforeSend: async () => {
      const { move } = currentRef.current!
      await kept?.save(sentNow(move))
      // Keeping it may have taken a while, and only now it goes out.
      go({ ...currentRef.current!, move: sentNow(move) })
    },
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

  async function check(move: SentMove, again: boolean, isSecond = false): Promise<void> {
    go({ move, step: { name: 'checking', again, waits: false } })
    isWorthAnother.current = false
    const mayStillLand = serverBusyMs(move) > 0
    const now = await writes.loadAgain(move.event)
    // What is kept has it looked up when the calendar is back.
    if (!isShown.current) return
    // Newer lists may have settled it meanwhile.
    if (currentRef.current?.move !== move || currentRef.current.step.name !== 'checking') return
    if (now === null) {
      if (isWorthAnother.current) return check(move, true)
      return go({ move, step: { name: 'unsure' } })
    }
    const verdict = now === 'gone' ? now : judgeMove(move, now)
    if (verdict === 'saved') return over()
    const isAsBefore = verdict === 'not_saved'
    if (isAsBefore && !isSecond && mayStillLand) {
      return go({ move, step: { name: 'checking', again, waits: true } })
    }
    go({ move, step: { name: 'told', stage: toldOf(move, now, isAsBefore) } })
  }

  function checkAgain(): void {
    const step = currentRef.current?.step
    if (step?.name === 'checking') isWorthAnother.current = true
    if (step?.name === 'unsure') void check(currentRef.current!.move, true)
  }

  /** Asks all of it anew, of the event as it was just loaded. */
  function tryAgain(): void {
    const told = currentRef.current
    if (told?.step.name !== 'told' || !told.step.stage.canRetry) return
    const { event, time } = told.move
    over()
    begin({ ...event, ...told.step.stage.event, startAt: event.startAt }, time)
  }

  const start = useEffectEvent((move: SentMove | null): void => {
    if (move === null) over()
    // Without its time of sending it counts as sent just now.
    else void check({ ...move, sentAtMs: move.sentAtMs ?? Date.now() }, false)
  })
  const unlock = useEffectEvent(() => go(null))
  useEffect(() => {
    isShown.current = true
    kept?.read().then(
      (move) => {
        if (isShown.current) start(move)
      },
      // It may be there, so it stays for the next start.
      () => {
        if (isShown.current) unlock()
      },
    )
    return () => {
      isShown.current = false
    }
  }, [kept])

  const step = current?.step
  const isUnsure = step?.name === 'unsure'
  const isChecking = step?.name === 'checking'
  const isCheckedAgain = isChecking && step.again
  const isWaiting = isChecking && step.waits

  const lookTwice = useEffectEvent(() => void check(current!.move, isCheckedAgain, true))
  useEffect(() => {
    if (!isWaiting) return
    const timer = setTimeout(() => lookTwice(), serverBusyMs(current!.move))
    return () => clearTimeout(timer)
    // Only the start of the wait sets the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWaiting])

  const checkByItself = useEffectEvent(checkAgain)
  const isNotKnown = isUnsure || isChecking
  useEffect(() => {
    if (!isNotKnown) return
    const checkWhen = (isBack: boolean): void => {
      if (isBack) checkByItself()
    }
    const stops = [onlineManager.subscribe(checkWhen), focusManager.subscribe(checkWhen)]
    return () => stops.forEach((stop) => stop())
  }, [isNotKnown])
  // Newer events mean that the server answers. They may be without this one, if it was deleted.
  useEffect(() => checkByItself(), [loadedAtMs])

  /** For when the event itself keeps failing to load: what newer lists show of it says enough. */
  const settle = useEffectEvent((): void => {
    if (step?.name !== 'unsure' && !isCheckedAgain) return
    const { move } = current!
    // A list asked for while the server could still write proves nothing.
    const doneAtMs = move.sentAtMs! + SERVER_DONE_MS
    const listed = events.find(({ id }) => id === move.event.id)
    if (freshSinceMs === null || freshSinceMs < doneAtMs || listed === undefined) return
    const verdict = judgeMove(move, listed)
    if (verdict === 'saved') return over()
    const now = { ...listed, description: null, plan: null }
    go({ move, step: { name: 'told', stage: toldOf(move, now, verdict === 'not_saved') } })
  })
  useEffect(() => settle(), [events, freshSinceMs, step])

  /** It landed after all, later than the second look: what was told is not true any more. */
  const takeBack = useEffectEvent((): void => {
    if (step?.name !== 'told' || !step.stage.canRetry) return
    const listed = events.find(({ id }) => id === current!.move.event.id)
    if (listed !== undefined && judgeMove(current!.move, listed) === 'saved') over()
  })
  useEffect(() => takeBack(), [events, step])

  const stage =
    step?.name === 'told' ? step.stage : named(questions.stage, current?.move.event.title ?? '')
  // Told: it was not saved, so the event is back where it was, or gone.
  const move = stage?.name === 'told' ? undefined : current?.move

  const placed = useCallback(
    (all: readonly ScheduleEvent[]): readonly ScheduleEvent[] => {
      if (move === undefined) return all
      const { event, time } = move
      const loaded = all.find(({ id }) => id === event.id) ?? event
      const localDate = localDateOf(time.startAt, timeZone)
      return [...all.filter(({ id }) => id !== event.id), { ...loaded, ...time, localDate }]
    },
    [move, timeZone],
  )

  const isSending = stage?.name === 'sending'
  const hasSheet = stage !== null && !isSending
  const isLocked = current !== null

  return {
    isLocked,
    // Undefined: what the phone keeps is not read yet, so nothing is known to be moved.
    trouble: current ? (hasSheet ? NEWS : BUSY) : null,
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
