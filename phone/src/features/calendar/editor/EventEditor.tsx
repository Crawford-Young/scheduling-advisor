// A stand-in: a title and a button, for the tests of the calendar around the editor.

import { useEffect, useState, type ReactElement } from 'react'
import { TextInput } from 'react-native'
import { Button } from '@/components/Button'
import { newEventId, useEventWrites } from '@/data/event-writes'
import { changesOf, createRequest, draftOf, newDraft, type EventDraft } from '@/pure/event-draft'
import type { EventTime, Slot } from '@/pure/event-times'
import type { EventDetail } from '@/pure/types'
import { ChangeQuestion, useChangeQuestions, type AskedEvent, type EventClock } from '../ChangeFlow'
import { Sheet } from '../Sheet'

export type EditorStart =
  | { readonly kind: 'new'; readonly slot: Slot }
  | { readonly kind: 'edit'; readonly event: AskedEvent }

export interface EventEditorProps extends EventClock {
  readonly start: EditorStart
  readonly onSaved: (event: EventDetail) => void
  readonly onClose: () => void
  readonly onPropose?: (proposed: { readonly title: string } & EventTime) => void
}

export function EventEditor(props: EventEditorProps): ReactElement {
  const { start, onSaved, onClose, onPropose, timeZone, use24h } = props
  const [draft, setDraft] = useState<EventDraft>(() =>
    start.kind === 'new' ? newDraft({ ...start.slot, timeZone }) : draftOf(start.event),
  )
  const writes = useEventWrites()
  const questions = useChangeQuestions({ onSaved })
  const { title, startAt, endAt, allDay } = draft
  useEffect(() => {
    if (startAt !== null && endAt !== null) onPropose?.({ title, startAt, endAt, allDay })
  }, [title, startAt, endAt, allDay, onPropose])

  async function add(): Promise<void> {
    const answer = await writes.create(createRequest(newEventId(), draft)!)
    if (answer.outcome === 'saved') onSaved(answer.event)
  }

  return (
    <Sheet onClose={onClose}>
      {questions.stage === null ? (
        <>
          <TextInput
            accessibilityLabel="Title"
            value={title}
            onChangeText={(text) => setDraft({ ...draft, title: text })}
          />
          <Button
            label={start.kind === 'new' ? 'Add event' : 'Save'}
            onPress={() => {
              if (start.kind === 'new') void add()
              else questions.ask(start.event, changesOf(start.event, draft))
            }}
          />
        </>
      ) : (
        <ChangeQuestion questions={questions} timeZone={timeZone} use24h={use24h} />
      )}
    </Sheet>
  )
}
