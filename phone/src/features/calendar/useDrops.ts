import { useEffect, useRef } from 'react'
import { changesOf, draftOf } from '@/pure/event-draft'
import type { EventTime } from '@/pure/event-times'
import type { EventDetail, ScheduleEvent } from '@/pure/types'
import { useChangeQuestions, type ChangeQuestions } from './ChangeFlow'

interface Drop {
  readonly event: ScheduleEvent
  readonly time: EventTime
  /** The event is where its data says from here on. */
  readonly settle: () => void
}

export interface Drops {
  readonly questions: ChangeQuestions
  readonly onDrop: (event: ScheduleEvent, time: EventTime) => Promise<void>
  readonly onCancel: () => void
}

/** Saves the events that are dropped, one after the other. */
export function useDrops(): Drops {
  const queue = useRef<readonly Drop[]>([])
  const questions = useChangeQuestions({ onSaved: next })
  const stage = questions.stage?.name

  // Nothing was saved, so it goes back before the answer is read and closed.
  useEffect(() => {
    if (stage === 'refused' || stage === 'changed_elsewhere') queue.current[0]?.settle()
  }, [stage])

  function start(): void {
    const drop = queue.current[0]
    if (drop === undefined) return
    const changes = changesOf(drop.event, { ...draftOf(drop.event), ...drop.time })
    if (changes === null) next()
    else questions.ask(drop.event, changes)
  }

  function next(saved?: EventDetail): void {
    const [done, ...rest] = queue.current
    done?.settle()
    // One dropped again meanwhile moves on from where this one left it.
    queue.current = rest.map((drop) =>
      drop.event.id === saved?.id
        ? {
            ...drop,
            event: { ...drop.event, ...saved, startAt: saved.startAt ?? drop.event.startAt },
          }
        : drop,
    )
    start()
  }

  return {
    questions,
    onDrop: (event, time) =>
      new Promise((settle) => {
        queue.current = [...queue.current, { event, time, settle }]
        if (queue.current.length === 1) start()
      }),
    onCancel: () => {
      questions.dismiss()
      next()
    },
  }
}
