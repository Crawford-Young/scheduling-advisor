// The form of a new event or of one that is there, with all it asks, in one `Sheet`.

import { useEffect, useEffectEvent, useState, type ReactElement } from 'react'
import { useData } from '@/data/DataProvider'
import { useEvent } from '@/data/useEvent'
import { todayIn } from '@/pure/days'
import type { EventTime } from '@/pure/event-times'
import type { EventDetail } from '@/pure/types'
import { ChangeQuestion, Question, type EventClock } from '../ChangeFlow'
import { Sheet } from '../Sheet'
import { EventForm } from './EventForm'
import { QuickSheet } from './QuickSheet'
import { useEventForm, type EditorStart } from './useEventForm'
import { WhenPanel, type WhenPart } from './WhenPanel'

export type { EditorStart } from './useEventForm'

export interface EventEditorProps extends EventClock {
  readonly start: EditorStart
  readonly onSaved: (event: EventDetail) => void
  /** After "Discard this event?" where something was entered. */
  readonly onClose: () => void
  /** Of a new event: at first, and with each other title or time. */
  readonly onPropose?: (proposed: { readonly title: string } & EventTime) => void
}

interface ReloadsProps {
  readonly eventId: string
  readonly onLoaded: (event: EventDetail) => void
}

/** Hands on the event each time it is loaded with something new, also after a refused save. */
function Reloads({ eventId, onLoaded }: ReloadsProps): null {
  const state = useEvent(eventId)
  const event = state.status === 'ready' ? state.event : null
  const handOn = useEffectEvent(onLoaded)
  useEffect(() => {
    if (event !== null) handOn(event)
  }, [event])
  return null
}

/** Always inside a `SheetHost` of the caller's. */
export function EventEditor(props: EventEditorProps): ReactElement {
  const { start, onSaved, onClose, onPropose, timeZone, use24h } = props
  const { nowMs } = useData()
  const form = useEventForm({ start, timeZone, onSaved, onClose })
  const { draft, event, questions, isBusy, isTyped } = form
  const [panel, setPanel] = useState<WhenPart | 'discard' | null>(null)
  const [isFull, setIsFull] = useState(start.kind === 'edit')
  const [isBack, setIsBack] = useState(false)

  const { title, startAt, endAt, allDay } = draft
  const propose = useEffectEvent((): void => {
    if (start.kind === 'edit' || startAt === null || endAt === null) return
    onPropose?.({ title, startAt, endAt, allDay })
  })
  useEffect(() => propose(), [title, startAt, endAt, allDay])

  const isAsking =
    questions.stage !== null && (questions.stage.name !== 'sending' || questions.stage.asked)
  if (!isBack && (isAsking || panel !== null)) setIsBack(true)

  /** One step: from a question or a panel to the form, and from there out. */
  function leave(): void {
    if (isBusy) return
    if (isAsking) questions.dismiss()
    else if (panel !== null) setPanel(null)
    else if (isTyped) setPanel('discard')
    else onClose()
  }

  function content(): ReactElement {
    if (isAsking) {
      return <ChangeQuestion questions={questions} timeZone={timeZone} use24h={use24h} />
    }
    if (panel === 'discard') {
      return (
        <Question
          title={event === null ? 'Discard this event?' : 'Discard your changes?'}
          lines={
            form.failure?.isUnknown
              ? ['It may have been saved already. Then it stays in your calendar.']
              : []
          }
          choices={[
            { label: 'Discard', look: 'danger', careful: true, onPress: onClose },
            { label: 'Keep editing', onPress: () => setPanel(null) },
          ]}
        />
      )
    }
    if (panel !== null) {
      return (
        <WhenPanel
          part={panel}
          form={form}
          timeZone={timeZone}
          use24h={use24h}
          onDone={() => setPanel(null)}
        />
      )
    }
    const clock = { today: todayIn(nowMs, timeZone), timeZone, use24h }
    const shared = { form, clock, isBack, onPickTime: setPanel }
    if (isFull) return <EventForm {...shared} />
    return (
      <QuickSheet
        {...shared}
        onMore={() => {
          setIsBack(true)
          setIsFull(true)
        }}
      />
    )
  }

  return (
    <>
      {event === null ? null : <Reloads eventId={event.id} onLoaded={form.take} />}
      {/* A new one for each content, so that it starts at its top. */}
      <Sheet key={isAsking ? 'question' : (panel ?? String(isFull))} onClose={leave}>
        {content()}
      </Sheet>
    </>
  )
}
