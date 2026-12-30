import { useEffect, useRef, useState } from 'react'

import { newEventId, useEventWrites } from '@/data/event-writes'
import { announce } from '@/features/session/check-in/useCheckInForm'
import {
  changesOf,
  createRequest,
  draftOf,
  draftProblems,
  newDraft,
  problemText,
  rebased,
  type EditedEvent,
  type EventDraft,
} from '@/pure/event-draft'
import { timedAgain, withAllDay } from '@/pure/event-form'
import type { Slot } from '@/pure/event-times'
import { refusalText } from '@/pure/refusal-text'
import type { CreateEventRequest, EventDetail } from '@/pure/types'
import { unknownText } from '@/pure/unknown-text'
import { useChangeQuestions, type AskedEvent, type ChangeQuestions } from '../ChangeFlow'

export type EditorStart =
  | { readonly kind: 'new'; readonly slot: Slot }
  | { readonly kind: 'edit'; readonly event: AskedEvent }

interface Failure {
  readonly text: string
  /** Nobody knows whether it was saved: the same request again is safe. */
  readonly isUnknown: boolean
}

export interface EventForm {
  readonly draft: EventDraft
  /** The event as it was when the draft was last laid over it. Null while there is none yet. */
  readonly event: AskedEvent | null
  /** What a try to save found wrong, as long as it is. */
  readonly problems: readonly string[]
  readonly failure: Failure | null
  /** The event was loaded again with other content. */
  readonly isNews: boolean
  /** Something would be lost with the form. */
  readonly isTyped: boolean
  /** On its way, or saved. Nothing changes then: what is on show is what was sent. */
  readonly isBusy: boolean
  readonly questions: ChangeQuestions
  readonly change: (to: (draft: EventDraft) => EventDraft) => void
  readonly setAllDay: (allDay: boolean) => void
  readonly save: () => void
  /** Takes the event as it was loaded by now, under what was typed. */
  readonly take: (event: EventDetail) => void
}

export interface EventFormOptions {
  readonly start: EditorStart
  readonly timeZone: string
  readonly onSaved: (event: EventDetail) => void
  readonly onClose: () => void
}

/** What was typed for one event, new or not, and its way to the server. */
export function useEventForm(options: EventFormOptions): EventForm {
  const { start, timeZone, onSaved, onClose } = options
  const writes = useEventWrites()
  // One for all tries of this form: the server knows by it that an event is there already.
  const [id, setId] = useState(newEventId)
  const [event, setEvent] = useState(start.kind === 'edit' ? start.event : null)
  const [first] = useState(() =>
    start.kind === 'edit' ? draftOf(start.event) : newDraft({ ...start.slot, timeZone }),
  )
  const [draft, setDraft] = useState(first)
  const [before, setBefore] = useState<EventDraft | null>(null)
  const [hasTried, setHasTried] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [isNews, setIsNews] = useState(false)
  const [isLocked, setIsLocked] = useState(false)
  // A ref too, since two taps can come before the first one is drawn.
  const locked = useRef(false)
  // The draft of every try to add it that may have made it.
  const sent = useRef<readonly EventDraft[]>([])
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = true
    return () => {
      isShown.current = false
    }
  }, [])

  function lock(on: boolean): void {
    locked.current = on
    setIsLocked(on)
  }

  /** It stays locked: a late second tap must not save twice while the sheet closes. */
  function finish(saved: EventDetail): void {
    lock(true)
    onSaved(saved)
  }

  const questions = useChangeQuestions({ onSaved: finish, onDeleted: onClose })
  const { stage } = questions
  const isBusy = isLocked || (stage?.name === 'sending' && !stage.asked)
  const problems = draftProblems(draft, event ?? undefined).map(problemText)

  function fail(text: string, isUnknown: boolean): void {
    setFailure({ text, isUnknown })
    announce(text)
  }

  async function create(request: CreateEventRequest): Promise<void> {
    if (locked.current) return
    lock(true)
    sent.current = [...sent.current, draft]
    const answer = await writes.create(request)
    if (!isShown.current) return
    lock(false)
    if (answer.outcome === 'refused') {
      if (answer.code === 'not_saved') {
        setId(newEventId())
        sent.current = []
      }
      fail(refusalText(answer.code, 'create'), false)
    } else if (answer.outcome === 'unknown') {
      fail(unknownText(answer.kind, 'create'), true)
    } else {
      // An earlier try may have made it, and the person typed on since then. Only what differs
      // from a try is theirs: the event may have been changed somewhere else in the meantime.
      const mine = sent.current.reduce<EditedEvent>(
        (now, one) => ({ ...now, ...rebased({ ...one, seriesId: null }, now, draft) }),
        answer.event,
      )
      const rest = changesOf(answer.event, draftOf(mine))
      if (rest === null) {
        announce('Event saved')
        finish(answer.event)
      } else {
        setFailure(null)
        setEvent(answer.event)
        setDraft(draftOf(mine))
        questions.ask(answer.event, rest)
      }
    }
  }

  /** The button is busy after the first tap; `create` and the questions hold back a second. */
  function save(): void {
    setHasTried(true)
    setIsNews(false)
    if (problems.length > 0) {
      announce(problems.join(' '))
      return
    }
    if (event === null) {
      void create(createRequest(id, draft)!)
      return
    }
    const changes = changesOf(event, draft)
    if (changes === null) onClose()
    else questions.ask(event, changes)
  }

  return {
    draft,
    event,
    problems: hasTried ? problems : [],
    failure,
    isNews,
    isTyped: changesOf(event ?? { ...first, seriesId: null }, draft) !== null,
    isBusy,
    questions,
    change(to) {
      if (!isBusy) setDraft(to)
    },
    setAllDay(allDay) {
      if (isBusy) return
      if (allDay) setBefore(draft)
      setDraft(allDay ? withAllDay(draft, true, timeZone, 0) : timedAgain(draft, before, timeZone))
    },
    save,
    take(now) {
      setEvent(now)
      const news = event && changesOf(event, draftOf(now))
      if (event === null || news === null) return
      setDraft(rebased(event, now, draft))
      // The list of events leaves out the notes: to learn them is no news. Nor is an own save, also
      // one whose answer was lost, or what the answer on show says already.
      const open = changesOf(now, draft) ?? {}
      const isOther = Object.keys(news).some((field) => field in open)
      const isSaid = stage?.name === 'changed_elsewhere' || stage?.name === 'sending' || isLocked
      if (isOther && event.description !== undefined && !isSaid) setIsNews(true)
    },
  }
}
