import { useCallback, useRef, useState } from 'react'
import { useData } from '@/data/DataProvider'
import { localDateOf } from '@/pure/days'
import { changesOf, draftOf } from '@/pure/event-draft'
import type { EventTime } from '@/pure/event-times'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { useChangeQuestions, type ChangeQuestions } from './ChangeFlow'
import type { DropEvent } from './useEventDrag'

interface Drop {
  /** As it was before the drop, or as the drop before this one left it. */
  readonly event: ScheduleEvent
  readonly time: EventTime
}

export interface Drops {
  readonly questions: ChangeQuestions
  readonly onDrop: DropEvent
  readonly onCancel: () => void
  /** The events, with those that are still being saved where they were dropped. */
  readonly placed: (events: readonly ScheduleEvent[]) => readonly ScheduleEvent[]
}

/** Saves the events that are dropped, one after the other. */
export function useDrops(): Drops {
  const { timeZone } = useData()
  // The ref is what is so now, for an answer that comes between two renders.
  const queue = useRef<readonly Drop[]>([])
  const [waiting, setWaiting] = useState<readonly Drop[]>([])
  const questions = useChangeQuestions({ onSaved: next })
  const stage = questions.stage?.name
  // Nothing was saved, so it goes back before the answer is read and closed.
  const wentBack = stage === 'refused' || stage === 'changed_elsewhere'

  function setQueue(drops: readonly Drop[]): void {
    queue.current = drops
    setWaiting(drops)
  }

  function start(): void {
    const drop = queue.current[0]
    if (drop === undefined) return
    const changes = changesOf(drop.event, { ...draftOf(drop.event), ...drop.time })
    if (changes === null) next()
    else questions.ask(drop.event, changes)
  }

  function next(saved?: EventDetail): void {
    // One dropped again meanwhile moves on from where this one left it.
    const rest = queue.current.slice(1).map((drop) =>
      drop.event.id === saved?.id
        ? {
            ...drop,
            event: { ...drop.event, ...saved, startAt: saved.startAt ?? drop.event.startAt },
          }
        : drop,
    )
    setQueue(rest)
    start()
  }

  function onDrop(event: ScheduleEvent, time: EventTime): void {
    const [first, ...rest] = queue.current
    if (first === undefined) {
      setQueue([{ event, time }])
      return start()
    }
    // What was dropped is the event where it stands now, not where the server has it.
    const before = [...rest, first].find((drop) => drop.event.id === event.id)
    const others = rest.filter((drop) => drop !== before)
    setQueue([first, ...others, { event: before?.event ?? event, time }])
  }

  const placed = useCallback(
    (events: readonly ScheduleEvent[]): readonly ScheduleEvent[] => {
      const drops = wentBack ? waiting.slice(1) : waiting
      if (drops.length === 0) return events
      const byId = new Map(events.map((event) => [event.id, event]))
      for (const { event, time } of drops) {
        const localDate = localDateOf(time.startAt, timeZone)
        byId.set(event.id, { ...(byId.get(event.id) ?? event), ...time, localDate })
      }
      return [...byId.values()]
    },
    [waiting, wentBack, timeZone],
  )

  return {
    questions,
    onDrop,
    onCancel: () => {
      questions.dismiss()
      next()
    },
    placed,
  }
}
