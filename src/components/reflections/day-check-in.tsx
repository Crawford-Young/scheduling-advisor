'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ChevronDown } from 'lucide-react'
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
  DAY_DID_LABEL,
  DAY_DIDNT_LABEL,
} from '@/lib/day-check-in'
import type { DayRating } from '@/lib/day-rating'
import { MAX_NOTE_LENGTH } from '@/lib/schemas/session-plan'
import {
  DayNoteField,
  NOTE_SAVED,
  type DayNoteFieldHandle,
} from '@/components/day-ratings/day-note-field'
import { RatingChoice } from '@/components/day-ratings/rating-choice'
import { useServerRatingMove } from '@/components/day-ratings/use-rating-pick'
import { CheckInMeasureFields } from '@/components/goals/check-in-measure-fields'
import {
  changedMeasureEntries,
  measureDraftsDirty,
  type CheckInMeasureField,
  type MeasureDraft,
  type MeasureDrafts,
} from '@/lib/goals/check-in-measures'
import type { CheckInMeasureEntryInput } from '@/lib/schemas/goals'
import { useDayEventsOpen } from '@/hooks/use-day-events-open'
import { saveDayCheckIn, startReflectionChat } from '@/server/actions/day-reflection'
import { clearDayRating, setDayRating } from '@/server/actions/day-ratings'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { NOTICED, noticeElse, noticeThen } from '@/lib/action-error-notice'

// The "Today" check-in on /check-in (cybond-specs#29): did / didn't and an
// optional note per event, the day's 1-5 rating (cybond-specs#34), ONE save for
// the day, and an optional hand-off to Cy. Session check-ins are shown
// read-only; they are answered on the session page. A row whose habit is
// linked to a goal asks for that goal's values (cybond-specs#39), written
// after the answers save, one write per event.
//
// As soon as a rating is picked, its optional private note sits beside it
// (DayNoteField): the note is the owner's alone and is never part of the
// hand-off to Cy, which starts a chat with no arguments. The field owns the
// typed text; text not yet saved counts as a change here, and "Save check-in"
// sends it through the field in the rating's one write, so a first note and
// its rating are one press and one write. The field's own "Save note" is
// offered once a rating is stored and carries that stored rating; it and the
// card's own save wait for each other. A cleared rating, saved or not, hides
// the field, and the field is told of a clear being saved like any other rating
// write, so the save it makes on going away waits for that clear and writes
// nothing once it landed, whatever was picked or typed since. While the card
// stays, a clear that lands takes the text the field held when the clear was
// saved (the note, edited or not), so a rating picked before its answer came
// back is saved alone; only text changed since stays beside that pick.
//
// A rating changed elsewhere (the calendar card, Your days on this page, Cy)
// wins over this card's pick, saved or not, as DayRatingEditor's does
// (`useServerRatingMove`); the card's own save coming back revalidated keeps
// it, and a move seen while a write is in flight is judged once it lands.

const SAVE_FAILED = 'Failed to save check-in'
const MEASURES_FAILED = 'Checked in, but the goal values did not save. Try again.'
const RATING_FAILED = 'Failed to save rating'
const NOTHING_ANSWERED = "Rate today, or choose Did or Didn't for an event."
const NOTHING_RATED = 'Choose a rating for today.'
const NOTHING_NEW = 'Nothing new to save.'
const RATING_LABEL = 'How was today?'
const START_FAILED = 'Could not start the chat. Try again.'
const NO_TOKENS_MESSAGE = 'You are out of tokens, so Cy cannot chat right now.'
/** A pending button stays focusable (aria-disabled), so it has to look held, too. */
const PENDING_STYLE = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50'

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
  /** The goal measure at fault, when the problem is one value's. */
  readonly measureId: string | null
  /** The event whose row holds that measure: the same measure on another row is not at fault. */
  readonly eventId: string | null
}

/** A failed write: the message, and the row and measure it is about, if one value's. */
interface Failure {
  readonly text: string
  readonly measureId: string | null
  readonly eventId: string | null
}

function plainFailure(text: string): Failure {
  return { text, measureId: null, eventId: null }
}

type FieldsByEvent = Readonly<Record<string, readonly CheckInMeasureField[]>>
type MeasureDraftsByEvent = Readonly<Record<string, MeasureDrafts>>

const NO_FIELDS: readonly CheckInMeasureField[] = []
const NO_MEASURE_FIELDS: FieldsByEvent = {}
const NO_DRAFTS: MeasureDrafts = {}

/** One event's value write: what it sends, and the drafts as they were sent. */
interface MeasureWrite {
  readonly eventId: string
  readonly entries: readonly CheckInMeasureEntryInput[]
  readonly sent: MeasureDrafts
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

interface ActionOk {
  readonly data: unknown
}

interface ActionFailure {
  readonly error: unknown
  readonly measureId?: string
}

type ActionResult = ActionOk | ActionFailure

/** Null when the action succeeded, else the message to show. */
function failureText(result: ActionResult | null, fallback: string): string | null {
  if (result !== null && !('error' in result)) return null
  return typeof result?.error === 'string' ? result.error : fallback
}

/** Writes the day's rating (null clears it); null on success, else the message. */
async function writeRating(date: string, rating: DayRating | null): Promise<string | null> {
  const action = rating === null ? clearDayRating({ date }) : setDayRating({ date, rating })
  // A thrown action (network) reads as a failed save, never a crash.
  return failureText(await action.catch(noticeThen(null)), RATING_FAILED)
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
            <span className="font-medium">
              {event.answer === 'did' ? DAY_DID_LABEL : DAY_DIDNT_LABEL}
            </span>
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

interface AnswerCounts {
  readonly did: number
  readonly didnt: number
}

/** The header text of the collapsed list: how many rows are answered Did and Didn't. */
function countsLabel({ did, didnt }: AnswerCounts): string {
  if (did === 0 && didnt === 0) return "Did / Didn't · none answered yet"
  return `Did ${did} · Didn't ${didnt}`
}

interface AnswersDisclosureProps {
  readonly counts: AnswerCounts
  readonly open: boolean
  readonly onToggle: () => void
  readonly controls: string
}

/** The button that shows or hides the Did / Didn't list, its counts always visible. */
function AnswersDisclosure({
  counts,
  open,
  onToggle,
  controls,
}: AnswersDisclosureProps): React.JSX.Element {
  return (
    <Button
      type="button"
      variant="ghost"
      className="-ml-3 min-h-11 gap-2 px-3"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      {countsLabel(counts)}
      <ChevronDown
        aria-hidden="true"
        className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`}
      />
    </Button>
  )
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
  /** Today's saved private note, if any; shown only to its owner, never sent to Cy. */
  readonly note?: string | null
  /** By event id, the goal values its check-in asks for; an event asking for none is absent. */
  readonly measureFields?: FieldsByEvent
}

export function DayCheckIn({
  reflection,
  canTalkToCy,
  note = null,
  measureFields = NO_MEASURE_FIELDS,
}: DayCheckInProps): React.JSX.Element {
  const router = useRouter()
  const listId = React.useId()
  const headingId = React.useId()
  const errorId = React.useId()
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
  // Goal values per event: edits and the drafts last saved; an untouched field shows its saved value.
  const [measureDrafts, setMeasureDrafts] = React.useState<MeasureDraftsByEvent>({})
  const [savedMeasures, setSavedMeasures] = React.useState<MeasureDraftsByEvent>({})
  const [error, setError] = React.useState<ShownError | null>(null)
  // The list is remembered per browser (collapsed until storage is read after
  // mount); a problem that names a row opens it for now without remembering that.
  const [storedOpen, setStoredOpen] = useDayEventsOpen()
  const [revealed, setRevealed] = React.useState(false)
  const listOpen = storedOpen || revealed
  const [pending, startTransition] = React.useTransition()
  // A save and a chat start share one in-flight guard; the ref closes the gap
  // before `pending` re-renders.
  const busy = React.useRef(false)
  // The note field's own save: it and the card's save wait for each other.
  const [noteSaving, setNoteSaving] = React.useState(false)
  const noteSavingRef = React.useRef(false)
  const [noteStatus, setNoteStatus] = React.useState<string | null>(null)
  // Counts the cleared ratings saved here, each of which took the note with it.
  const [noteCleared, setNoteCleared] = React.useState(0)
  // The field's typed text differs from the saved note; the card's save sends it.
  const [noteDirty, setNoteDirty] = React.useState(false)
  const noteField = React.useRef<DayNoteFieldHandle>(null)

  const { date } = reflection
  function ratingOf(edit: RatingEdit | null): DayRating | null {
    return edit !== null && edit.date === date ? edit.value : reflection.rating
  }
  const rating = ratingOf(ratingDraft)
  const storedRating = ratingOf(ratingSaved)
  const ratingDirty = rating !== storedRating
  const waiting = pending || noteSaving
  useServerRatingMove(reflection.rating, waiting, (server) => {
    // This card's own save, revalidated: keep it and any pick made since.
    if (ratingSaved?.date === date && ratingSaved.value === server) return
    setRatingDraft(null)
    setRatingSaved(null)
    setNoteStatus(null)
  })

  function fieldsOf(event: DayReflectionEvent): readonly CheckInMeasureField[] {
    return measureFields[event.id] ?? NO_FIELDS
  }
  function measuresDirty(event: DayReflectionEvent): boolean {
    const edited = measureDrafts[event.id] ?? NO_DRAFTS
    return measureDraftsDirty(fieldsOf(event), edited, savedMeasures[event.id] ?? NO_DRAFTS)
  }

  const dirty =
    ratingDirty ||
    noteDirty ||
    editable.some((e) => !sameDraft(draftFor(drafts, e), draftFor(saved, e)) || measuresDirty(e))
  const anySaved =
    savedHere || storedRating !== null || editable.some((e) => draftFor(saved, e).answer !== null)

  function showError(
    text: string,
    at: { readonly eventId: string; readonly measureId: string } | null = null,
    reveal = false,
  ): void {
    if (reveal) setRevealed(true)
    setError((prev) => ({
      id: (prev?.id ?? 0) + 1,
      text,
      measureId: at?.measureId ?? null,
      eventId: at?.eventId ?? null,
    }))
  }

  function changeMeasure(event: DayReflectionEvent, measureId: string, draft: MeasureDraft): void {
    setMeasureDrafts((prev) => ({
      ...prev,
      [event.id]: { ...(prev[event.id] ?? NO_DRAFTS), [measureId]: draft },
    }))
  }

  /** Each row's changed values, or the first refusal (shown). */
  function measureWrites(
    current: readonly { readonly event: DayReflectionEvent; readonly draft: Draft }[],
  ): MeasureWrite[] | null {
    const writes: MeasureWrite[] = []
    for (const { event, draft } of current) {
      const sent = measureDrafts[event.id] ?? NO_DRAFTS
      const changed = changedMeasureEntries(
        fieldsOf(event),
        sent,
        savedMeasures[event.id] ?? NO_DRAFTS,
      )
      if ('error' in changed) {
        showError(changed.error, { eventId: event.id, measureId: changed.measureId }, true)
        return null
      }
      const [first] = changed.entries
      if (first === undefined) continue
      // A value hangs off the event's check-in, so the row needs an answer.
      if (draft.answer === null) {
        showError(
          `Choose Did or Didn't for “${event.title}” to log its goal values.`,
          { eventId: event.id, measureId: first.measureId },
          true,
        )
        return null
      }
      writes.push({ eventId: event.id, entries: changed.entries, sent })
    }
    return writes
  }

  /** One write per event, each marked saved on its own; the first failure's message, else null. */
  async function writeMeasures(writes: readonly MeasureWrite[]): Promise<Failure | null> {
    const failures = await Promise.all(
      writes.map(async ({ eventId, entries, sent }) => {
        // A thrown action (network) reads as a failed save, never a crash.
        const result = await logCheckInMeasures({ eventId, entries }).catch(noticeThen(null))
        const text = failureText(result, MEASURES_FAILED)
        if (text === null) {
          setSavedMeasures((prev) => ({ ...prev, [eventId]: sent }))
          return null
        }
        // A refusal that names a measure marks that field on this event's row alone.
        const measureId = result !== null && 'measureId' in result ? result.measureId : undefined
        return {
          text,
          measureId: measureId ?? null,
          eventId: measureId === undefined ? null : eventId,
        }
      }),
    )
    return failures.find((failure): failure is Failure => failure !== null) ?? null
  }

  function update(event: DayReflectionEvent, change: Partial<Draft>): void {
    setDrafts((prev) => ({ ...prev, [event.id]: { ...draftFor(prev, event), ...change } }))
  }

  /** Why there is nothing to send: the save is unchanged, or nothing is chosen yet. */
  function nothingToSave(answered: boolean): string {
    if (answered || rating !== null) return NOTHING_NEW
    return editable.length > 0 ? NOTHING_ANSWERED : NOTHING_RATED
  }

  /**
   * The write for the rating's row, if it changed: typed note text goes with the
   * rating shown in the field's one write, else a changed rating goes alone.
   */
  function rowWrite(): Promise<string | null> | null {
    if (noteDirty && rating !== null && noteField.current !== null) {
      return noteField.current.flush(rating)
    }
    if (!ratingDirty) return null
    const write = writeRating(date, rating)
    // The field is told, so text typed while this is in flight and saved on
    // going away goes with the new rating, not the one being replaced, and
    // with nothing after a clear; a clear that lands also empties the text the
    // field holds now.
    noteField.current?.carry(rating, write)
    return write
  }

  /** Saves the answered drafts, a changed rating and typed note text; true on success, else the error is shown. */
  async function persist(): Promise<boolean> {
    const current = editable.map((e) => ({ event: e, draft: draftFor(drafts, e) }))
    const orphan = current.find(({ draft }) => draft.answer === null && draft.note.trim() !== '')
    const changed = current.filter(({ event, draft }) => !sameDraft(draft, draftFor(saved, event)))
    if (orphan !== undefined) {
      showError(`Choose Did or Didn't for “${orphan.event.title}” to keep its note.`, null, true)
      return false
    }
    const values = measureWrites(current)
    if (values === null) return false
    const entries = changed.flatMap(({ event, draft: { answer, note } }) =>
      answer === null ? [] : [{ eventId: event.id, answer, note }],
    )
    const row = rowWrite()
    if (entries.length === 0 && values.length === 0 && row === null) {
      const text = nothingToSave(current.some(({ draft }) => draft.answer !== null))
      // Nothing answered points at the rows, so they are shown for the moment.
      showError(text, null, text === NOTHING_ANSWERED)
      return false
    }
    const snapshot: Drafts = Object.fromEntries(
      entries.map(({ eventId, answer, note }) => [eventId, { answer, note }]),
    )
    // The answers and the rating are independent: each write that lands is
    // marked saved, so a retry resends only what failed. The goal values need
    // the answers' check-in rows, so they go once the answers saved; when only
    // values changed, the answers are not resent.
    const writes: Promise<Failure | null>[] = []
    if (entries.length > 0 || values.length > 0) {
      const answers =
        entries.length === 0
          ? Promise.resolve(null)
          : saveDayCheckIn({ entries })
              // A thrown action (network) reads as a failed save, never a crash.
              .catch(noticeThen(null))
              .then((result) => {
                const text = failureText(result, SAVE_FAILED)
                if (text === null) setSaved((prev) => ({ ...prev, ...snapshot }))
                return text === null ? null : plainFailure(text)
              })
      writes.push(answers.then((failure) => failure ?? writeMeasures(values)))
    }
    if (row !== null) {
      writes.push(
        row.then((failure) => {
          if (failure !== null) return plainFailure(failure)
          setRatingSaved({ date, value: rating })
          // The note went with its rating's row.
          if (rating === null) setNoteCleared((count) => count + 1)
          return null
        }),
      )
    }
    const failure = (await Promise.all(writes)).find((f): f is Failure => f !== null)
    if (failure !== undefined) {
      showError(
        failure.text,
        failure.eventId === null || failure.measureId === null
          ? null
          : { eventId: failure.eventId, measureId: failure.measureId },
      )
      return false
    }
    setSavedHere(true)
    setError(null)
    return true
  }

  function run(task: () => Promise<void>): void {
    if (busy.current || noteSavingRef.current) return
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
      const result = await startReflectionChat().catch(noticeElse(null))
      // An older build's start says so itself; the chat line would only repeat it.
      if (result === NOTICED) return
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

  function noteSaveStarted(): void {
    noteSavingRef.current = true
    setNoteSaving(true)
    setNoteStatus(null)
  }

  function noteSaveLanded(failure: string | null): void {
    noteSavingRef.current = false
    setNoteSaving(false)
    if (failure !== null) return showError(failure)
    setNoteStatus(NOTE_SAVED)
    setError(null)
  }

  const answerCounts = reflection.events.reduce<AnswerCounts>(
    (counts, event) => {
      const answer = event.sessionCheckIn ? event.answer : draftFor(drafts, event).answer
      return {
        did: counts.did + (answer === 'did' ? 1 : 0),
        didnt: counts.didnt + (answer === 'didnt' ? 1 : 0),
      }
    },
    { did: 0, didnt: 0 },
  )

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <h2 id={headingId} className="text-lg font-semibold">
        Today · {reflection.dayLabel}
      </h2>
      {reflection.events.length === 0 ? (
        <p className="text-muted-foreground text-sm">Nothing on your calendar today.</p>
      ) : (
        <div className="space-y-2">
          <AnswersDisclosure
            counts={answerCounts}
            open={listOpen}
            controls={listId}
            onToggle={() => {
              setStoredOpen(!listOpen)
              setRevealed(false)
            }}
          />
          <ul id={listId} hidden={!listOpen} className="divide-border divide-y border-y">
            {reflection.events.map((event) => {
              if (event.sessionCheckIn) return <SessionRow key={event.id} event={event} />
              const draft = draftFor(drafts, event)
              const fields = fieldsOf(event)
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
                  {fields.length > 0 && (
                    <div className="w-full">
                      <CheckInMeasureFields
                        fields={fields}
                        drafts={measureDrafts[event.id] ?? NO_DRAFTS}
                        idPrefix={`day-goal-${event.id}`}
                        context={event.title}
                        invalidId={error?.eventId === event.id ? error.measureId : null}
                        describedBy={errorId}
                        onChange={(measureId, measureDraft) =>
                          changeMeasure(event, measureId, measureDraft)
                        }
                      />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <div className="space-y-2">
        <p className="text-sm font-medium">{RATING_LABEL}</p>
        <RatingChoice
          label={RATING_LABEL}
          value={rating}
          onChange={(value) => setRatingDraft({ date, value })}
          onClear={() => setRatingDraft({ date, value: null })}
        />
        {/* The field shows for the rating picked, so a first note is saved with
            it by "Save check-in"; the note's own writes carry the stored rating.
            Keyed by day, and mounted around a cleared rating (told as soon as
            it is cleared here, saved or not) and told of each rating write, so
            going away never brings a cleared day back. */}
        <DayNoteField
          key={date}
          ref={noteField}
          date={date}
          rating={rating}
          stored={storedRating}
          note={note}
          subject="today"
          busy={pending}
          cleared={noteCleared}
          onSaving={noteSaveStarted}
          onSaved={noteSaveLanded}
          onEdited={() => setNoteStatus(null)}
          onDirtyChange={setNoteDirty}
        />
        <p aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
          {storedRating !== null && noteStatus}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {/* Always offered: even an empty day can be rated. */}
        <Button
          type="button"
          size="lg"
          aria-disabled={waiting}
          className={PENDING_STYLE}
          onClick={save}
        >
          Save check-in
        </Button>
        {canTalkToCy && (
          <Button
            type="button"
            size="lg"
            variant="outline"
            aria-disabled={waiting}
            className={PENDING_STYLE}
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
        <p id={errorId} role="alert" className="text-destructive-text w-full text-sm empty:hidden">
          {error !== null && <span key={error.id}>{error.text}</span>}
        </p>
      </div>
    </section>
  )
}
