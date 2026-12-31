'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarPlus } from 'lucide-react'
import { setGoalDoneEvent } from '@/server/actions/goals'
import { actionErrorText } from '@/lib/goals/builder'
import { Button } from '@/lib/ui'
import { FormField, SELECT_CLASS } from './form-field'
import { addDoneEvent } from './goal-follow-ups'
import { noticeActionError, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'

// A milestone's done event on its goal page (cybond-specs#39 slice 3): the
// event whose completion achieves the goal. Every write is an existing server
// action that takes the caller from `auth()`; only the goal and event ids are
// sent. Creating the event reuses the builder's follow-up (`addDoneEvent`), and
// an event created but not linked is linked on a retry, never created twice.

const CHOOSE_EVENT = 'Choose an event'
const SAVE_FAILED = 'Could not update the done event. Try again.'

export interface DoneEventLink {
  readonly id: string
  readonly title: string
  /** Its local day, "Apr 11, 2027"; null when the event has no time yet. */
  readonly dateLabel: string | null
  /** Its day on the calendar. */
  readonly href: string
  readonly completed: boolean
}

export interface DoneEventChoice {
  readonly id: string
  readonly title: string
  readonly dateLabel: string
}

export interface DoneEventProps {
  readonly goalId: string
  readonly archived: boolean
  /** The title a newly created event gets: the goal's own. */
  readonly eventTitle: string
  /** The milestone's date, `YYYY-MM-DD`: the day a created event fills. */
  readonly targetDate: string
  readonly targetDateLabel: string
  readonly event: DoneEventLink | null
  /** The owner's one-off events that can be picked. */
  readonly options: readonly DoneEventChoice[]
}

/** Shows a milestone's done event and lets its owner set, change, create or clear it. */
export function DoneEvent({
  goalId,
  archived,
  eventTitle,
  targetDate,
  targetDateLabel,
  event,
  options,
}: DoneEventProps): React.JSX.Element {
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const [error, setError] = React.useState('')
  const [picked, setPicked] = React.useState('')
  // An event "Add" created but could not link: "Try again" links it.
  const [unlinked, setUnlinked] = React.useState<string | null>(null)
  const headingId = `done-event-${goalId}`
  const choices = options.filter((option) => option.id !== event?.id)

  function run(action: () => Promise<string | null>): void {
    setError('')
    startTransition(async () => {
      const failure = await action()
      if (failure !== null) {
        setError(failure)
        return
      }
      setPicked('')
      React.startTransition(() => router.refresh())
    })
  }

  /** Links `eventId` (null clears it); a refusal or a thrown call reads as the failure text. */
  async function link(eventId: string | null): Promise<string | null> {
    try {
      const result = await setGoalDoneEvent({ goalId, eventId })
      return 'error' in result ? actionErrorText(result.error, SAVE_FAILED) : null
    } catch (error) {
      noticeActionError(error)
      return SAVE_FAILED
    }
  }

  function setEvent(eventId: string | null): void {
    run(async () => {
      const failure = await link(eventId)
      // Another event is linked, or none: a later "Add" creates a fresh one.
      if (failure === null) setUnlinked(null)
      return failure
    })
  }

  function createEvent(): void {
    run(async () => {
      if (unlinked !== null) {
        const failure = await link(unlinked)
        if (failure === null) setUnlinked(null)
        return failure
      }
      const outcome = await addDoneEvent(goalId, { title: eventTitle, date: targetDate })
      setUnlinked(outcome.unlinkedId)
      if (outcome.unconfirmed !== null) return UNCONFIRMED_NOTICE
      return outcome.missed === null ? null : `Could not add ${outcome.missed}. Try again.`
    })
  }

  function handleSubmit(submit: React.FormEvent<HTMLFormElement>): void {
    submit.preventDefault()
    if (picked === '') {
      setError(CHOOSE_EVENT)
      return
    }
    setEvent(picked)
  }

  const state = event?.completed ? 'Completed' : 'Not completed yet'
  return (
    <section aria-labelledby={headingId} className="bg-card space-y-4 rounded-lg border p-4">
      <h2 id={headingId} className="text-base font-semibold">
        Done event
      </h2>
      {event === null ? (
        <p className="text-muted-foreground text-sm">
          No done event yet. Completing it achieves this goal; without one, the goal is achieved
          when every dated target is met.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1">
            <Link
              href={event.href}
              className="inline-flex min-h-11 items-center font-medium break-words underline underline-offset-4"
            >
              {event.title}
            </Link>
            <p className="text-muted-foreground text-sm">
              {event.dateLabel === null ? state : `${event.dateLabel} · ${state}`}
            </p>
          </div>
          {!archived && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              aria-label="Clear done event"
              disabled={pending}
              onClick={() => setEvent(null)}
            >
              Clear
            </Button>
          )}
        </div>
      )}
      {!archived && choices.length > 0 && (
        <form noValidate onSubmit={handleSubmit} className="space-y-3">
          <FormField id={`${headingId}-pick`} label="Event">
            {(aria) => (
              <select
                {...aria}
                className={SELECT_CLASS}
                value={picked}
                onChange={(e) => setPicked(e.target.value)}
              >
                <option value="">{CHOOSE_EVENT}</option>
                {choices.map((option) => (
                  <option key={option.id} value={option.id}>
                    {`${option.title} (${option.dateLabel})`}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <Button type="submit" variant="outline" className="min-h-11" disabled={pending}>
            Set as done event
          </Button>
        </form>
      )}
      {!archived && event === null && (
        <Button
          type="button"
          variant="outline"
          className="h-auto min-h-11 whitespace-normal"
          disabled={pending}
          onClick={createEvent}
        >
          <CalendarPlus aria-hidden="true" />
          {`Add “${eventTitle}” on ${targetDateLabel}`}
        </Button>
      )}
      <p role="alert" className="text-destructive-text text-sm">
        {error}
      </p>
    </section>
  )
}
