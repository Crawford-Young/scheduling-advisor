'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Label,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from '@/lib/ui'
import {
  NO_TOKENS_ERROR,
  answerableEvents,
  type DayAnswer,
  type DayReflection,
  type DayReflectionEvent,
} from '@/lib/day-check-in'
import type { DayRating } from '@/lib/day-rating'
import { MAX_NOTE_LENGTH } from '@/lib/schemas/session-plan'
import { RatingChoice } from '@/components/day-ratings/rating-choice'
import { saveDayCheckIn, startReflectionChat } from '@/server/actions/day-reflection'
import { clearDayRating, setDayRating } from '@/server/actions/day-ratings'

// The "Today" check-in on /reflections (cybond-specs#29): did / didn't and an
// optional note per event, the day's 1-5 rating (cybond-specs#34), ONE save for
// the day, and an optional hand-off to Cy. Session check-ins are shown
// read-only; they are answered on the session page.

const SAVE_FAILED = 'Failed to save check-in'
const RATING_FAILED = 'Failed to save rating'
const NOTHING_ANSWERED = "Rate today, or choose Did or Didn't for an event."
const NOTHING_RATED = 'Choose a rating for today.'
const NOTHING_NEW = 'Nothing new to save.'
const RATING_LABEL = 'How was today?'
const START_FAILED = 'Could not start the chat. Try again.'
const NO_TOKENS_MESSAGE = 'You are out of tokens, so Cy cannot chat right now.'

const ANSWER_OPTIONS = [
  { value: 'did', label: 'Did' },
  { value: 'didnt', label: "Didn't" },
] as const

interface Draft {
  readonly answer: DayAnswer | null
  readonly note: string
}

type Drafts = Readonly<Record<string, Draft>>

interface ShownError {
  readonly id: number
  readonly text: string
}

function isAnswer(value: string): value is DayAnswer {
  return value === 'did' || value === 'didnt'
}

/** The draft for an event: the user's edit, else the event's current server values. */
function draftFor(drafts: Drafts, event: DayReflectionEvent): Draft {
  return drafts[event.id] ?? { answer: event.answer, note: event.note }
}

function sameDraft(a: Draft, b: Draft): boolean {
  return a.answer === b.answer && a.note.trim() === b.note.trim()
}

/** A rating the user chose (or cleared) here, for the local date it was chosen on. */
interface RatingEdit {
  readonly date: string
  readonly value: DayRating | null
}

type ActionResult = { readonly data: unknown } | { readonly error: unknown }

/** Null when the action succeeded, else the message to show. */
function failureText(result: ActionResult | null, fallback: string): string | null {
  if (result !== null && !('error' in result)) return null
  return typeof result?.error === 'string' ? result.error : fallback
}

/** Writes the day's rating (null clears it); null on success, else the message. */
async function writeRating(date: string, rating: DayRating | null): Promise<string | null> {
  const action = rating === null ? clearDayRating({ date }) : setDayRating({ date, rating })
  // A thrown action (network) reads as a failed save, never a crash.
  return failureText(await action.catch(() => null), RATING_FAILED)
}

interface AnswerChoiceProps {
  readonly title: string
  readonly answer: DayAnswer | null
  readonly onChange: (answer: DayAnswer) => void
}

/** Did / Didn't as a radio group; a chosen answer never un-presses. */
function AnswerChoice({ title, answer, onChange }: AnswerChoiceProps): React.JSX.Element {
  return (
    <ToggleGroup
      type="single"
      role="radiogroup"
      aria-label={`Did you do it? ${title}`}
      variant="outline"
      size="lg"
      value={answer ?? ''}
      onValueChange={(value) => {
        if (isAnswer(value)) onChange(value)
      }}
    >
      {ANSWER_OPTIONS.map((option) => (
        <ToggleGroupItem key={option.value} value={option.value} className="px-4">
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

interface NoteFieldProps {
  readonly eventId: string
  readonly title: string
  readonly note: string
  readonly startOpen: boolean
  readonly onChange: (note: string) => void
}

/** The optional note, behind a disclosure; open from the start when one is saved. */
function NoteField({
  eventId,
  title,
  note,
  startOpen,
  onChange,
}: NoteFieldProps): React.JSX.Element {
  const [open, setOpen] = React.useState(startOpen)
  const fieldId = `day-note-${eventId}`
  const label = note.trim() === '' ? 'Add a note' : 'Edit note'
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full space-y-2">
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 min-h-11 px-2"
          aria-label={`${label}, ${title}`}
        >
          {label}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-1">
        <Label htmlFor={fieldId} className="text-sm">
          Note
        </Label>
        <Textarea
          id={fieldId}
          aria-label={`Note, ${title}`}
          maxLength={MAX_NOTE_LENGTH}
          rows={2}
          value={note}
          onChange={(e) => onChange(e.target.value)}
        />
      </CollapsibleContent>
    </Collapsible>
  )
}

interface EventRowProps {
  readonly event: DayReflectionEvent
}

function EventTitle({ event }: EventRowProps): React.JSX.Element {
  return (
    <div className="min-w-0 flex-1">
      <p className="font-medium break-words">{event.title}</p>
      <p className="text-muted-foreground text-sm">{event.timeLabel}</p>
    </div>
  )
}

function SessionRow({ event }: EventRowProps): React.JSX.Element {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <EventTitle event={event} />
      <p className="text-sm">
        {event.answer !== null && (
          <>
            <span className="font-medium">{event.answer === 'did' ? 'Did it' : "Didn't"}</span>
            {' · '}
          </>
        )}
        <Link
          href={`/sessions/${event.id}`}
          className="inline-flex min-h-11 items-center underline underline-offset-4"
          aria-label={`Session check-in, ${event.title}`}
        >
          Session check-in
        </Link>
      </p>
    </li>
  )
}

interface SaveStatusProps {
  readonly pending: boolean
  readonly saved: boolean
}

function SaveStatus({ pending, saved }: SaveStatusProps): React.JSX.Element {
  if (pending) return <span className="text-muted-foreground">Saving…</span>
  if (!saved) return <span className="text-muted-foreground">Not saved yet.</span>
  return <span className="font-medium">Saved.</span>
}

export interface DayCheckInProps {
  readonly reflection: DayReflection
  /** The server read at least one token; a failed read is false. */
  readonly canTalkToCy: boolean
}

export function DayCheckIn({ reflection, canTalkToCy }: DayCheckInProps): React.JSX.Element {
  const router = useRouter()
  const headingId = React.useId()
  const editable = answerableEvents(reflection)
  // Only the user's own edits and their last-saved snapshot live in state; an
  // untouched row always reads the current props, so a revalidation shows through
  // and is never overwritten by a stale mount-time copy.
  const [drafts, setDrafts] = React.useState<Drafts>({})
  const [saved, setSaved] = React.useState<Drafts>({})
  // The rating follows the same rule; an edit for another date (the day turned
  // over under an open page) is ignored rather than saved against today.
  const [ratingDraft, setRatingDraft] = React.useState<RatingEdit | null>(null)
  const [ratingSaved, setRatingSaved] = React.useState<RatingEdit | null>(null)
  // A save landed on this page, so "Saved." holds even after clearing the rating.
  const [savedHere, setSavedHere] = React.useState(false)
  const [error, setError] = React.useState<ShownError | null>(null)
  const [pending, startTransition] = React.useTransition()
  // A save and a chat start share one in-flight guard; the ref closes the gap
  // before `pending` re-renders.
  const busy = React.useRef(false)

  const { date } = reflection
  function ratingOf(edit: RatingEdit | null): DayRating | null {
    return edit !== null && edit.date === date ? edit.value : reflection.rating
  }
  const rating = ratingOf(ratingDraft)
  const storedRating = ratingOf(ratingSaved)
  const ratingDirty = rating !== storedRating

  const dirty =
    ratingDirty || editable.some((e) => !sameDraft(draftFor(drafts, e), draftFor(saved, e)))
  const anySaved =
    savedHere || storedRating !== null || editable.some((e) => draftFor(saved, e).answer !== null)

  function showError(text: string): void {
    setError((prev) => ({ id: (prev?.id ?? 0) + 1, text }))
  }

  function update(event: DayReflectionEvent, change: Partial<Draft>): void {
    setDrafts((prev) => ({ ...prev, [event.id]: { ...draftFor(prev, event), ...change } }))
  }

  /** Why there is nothing to send: the save is unchanged, or nothing is chosen yet. */
  function nothingToSave(answered: boolean): string {
    if (answered || rating !== null) return NOTHING_NEW
    return editable.length > 0 ? NOTHING_ANSWERED : NOTHING_RATED
  }

  /** Saves the answered drafts and a changed rating; true on success, else the error is shown. */
  async function persist(): Promise<boolean> {
    const current = editable.map((e) => ({ event: e, draft: draftFor(drafts, e) }))
    const orphan = current.find(({ draft }) => draft.answer === null && draft.note.trim() !== '')
    const changed = current.filter(({ event, draft }) => !sameDraft(draft, draftFor(saved, event)))
    if (orphan !== undefined) {
      showError(`Choose Did or Didn't for “${orphan.event.title}” to keep its note.`)
      return false
    }
    const entries = changed.flatMap(({ event, draft: { answer, note } }) =>
      answer === null ? [] : [{ eventId: event.id, answer, note }],
    )
    if (entries.length === 0 && !ratingDirty) {
      showError(nothingToSave(current.some(({ draft }) => draft.answer !== null)))
      return false
    }
    const snapshot: Drafts = Object.fromEntries(
      entries.map(({ eventId, answer, note }) => [eventId, { answer, note }]),
    )
    // The two writes are independent: each one that lands is marked saved, so a
    // retry resends only what failed.
    const writes: Promise<string | null>[] = []
    if (entries.length > 0) {
      writes.push(
        saveDayCheckIn({ entries })
          // A thrown action (network) reads as a failed save, never a crash.
          .catch(() => null)
          .then((result) => {
            const failure = failureText(result, SAVE_FAILED)
            if (failure === null) setSaved((prev) => ({ ...prev, ...snapshot }))
            return failure
          }),
      )
    }
    if (ratingDirty) {
      writes.push(
        writeRating(date, rating).then((failure) => {
          if (failure === null) setRatingSaved({ date, value: rating })
          return failure
        }),
      )
    }
    const failure = (await Promise.all(writes)).find((text): text is string => text !== null)
    if (failure !== undefined) {
      showError(failure)
      return false
    }
    setSavedHere(true)
    setError(null)
    return true
  }

  function run(task: () => Promise<void>): void {
    if (busy.current) return
    busy.current = true
    startTransition(async () => {
      try {
        await task()
      } finally {
        busy.current = false
      }
    })
  }

  function save(): void {
    run(async () => {
      await persist()
    })
  }

  function talkToCy(): void {
    run(async () => {
      if (dirty && !(await persist())) return
      const result = await startReflectionChat().catch(() => null)
      if (result === null) {
        showError(START_FAILED)
        return
      }
      if ('error' in result) {
        showError(result.error === NO_TOKENS_ERROR ? NO_TOKENS_MESSAGE : result.error)
        return
      }
      router.push(`/chat/${result.data.id}?seed=day`)
    })
  }

  return (
    // `#day-check-in` is the anchor the calendar's evening prompt and Me link to.
    <section id="day-check-in" aria-labelledby={headingId} className="scroll-mt-4 space-y-4">
      <h2 id={headingId} className="text-lg font-semibold">
        Today · {reflection.dayLabel}
      </h2>
      {reflection.events.length === 0 ? (
        <p className="text-muted-foreground text-sm">Nothing on your calendar today.</p>
      ) : (
        <ul className="divide-border divide-y border-y">
          {reflection.events.map((event) => {
            if (event.sessionCheckIn) return <SessionRow key={event.id} event={event} />
            const draft = draftFor(drafts, event)
            return (
              <li key={event.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <EventTitle event={event} />
                <AnswerChoice
                  title={event.title}
                  answer={draft.answer}
                  onChange={(answer) => update(event, { answer })}
                />
                <NoteField
                  eventId={event.id}
                  title={event.title}
                  note={draft.note}
                  startOpen={event.note !== ''}
                  onChange={(note) => update(event, { note })}
                />
              </li>
            )
          })}
        </ul>
      )}
      <div className="space-y-2">
        <p className="text-sm font-medium">{RATING_LABEL}</p>
        <RatingChoice
          label={RATING_LABEL}
          value={rating}
          onChange={(value) => setRatingDraft({ date, value })}
          onClear={() => setRatingDraft({ date, value: null })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Always offered: even an empty day can be rated. */}
        <Button type="button" size="lg" aria-disabled={pending} onClick={save}>
          Save check-in
        </Button>
        {canTalkToCy && (
          <Button
            type="button"
            size="lg"
            variant="outline"
            aria-disabled={pending}
            onClick={talkToCy}
          >
            Talk it through with Cy
          </Button>
        )}
        <p aria-live="polite" className="text-sm">
          <SaveStatus pending={pending} saved={anySaved && !dirty} />
        </p>
        {/* Always mounted so it is a live region before text arrives; keyed so the
            same message twice is a new node, announced again. */}
        <p role="alert" className="text-destructive-text w-full text-sm empty:hidden">
          {error !== null && <span key={error.id}>{error.text}</span>}
        </p>
      </div>
    </section>
  )
}
