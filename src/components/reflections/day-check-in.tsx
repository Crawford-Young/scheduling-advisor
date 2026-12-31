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
  CHECK_IN_FIRST_ERROR,
  DAY_DIDNT_LABEL,
} from '@/lib/day-check-in'
import {
  NOTE_SAVE_FAILED,
  RATING_CLEAR_FAILED,
  RATING_SAVE_FAILED,
  daysBefore,
  type DayRating,
} from '@/lib/day-rating'
import { changedValues } from '@/lib/field-changes'
import { CHECK_IN_SAVE_FAILED, MEASURES_SAVE_FAILED } from '@/lib/refusals'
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
import { cn } from '@/lib/utils'
import { useDayEventsOpen } from '@/hooks/use-day-events-open'
import { saveDayCheckInChanges, startReflectionChat } from '@/server/actions/day-reflection'
import { clearDayRating, setDayRating } from '@/server/actions/day-ratings'
import { logCheckInMeasures } from '@/server/actions/check-in-measures'
import { NOTICED, noticeElse, noticeThen } from '@/lib/action-error-notice'
import { mayBeStored } from '@/lib/may-be-stored'
import { UnsureSave } from '@/components/forms/unsure-save'
import { useLocalToday } from '@/components/day-ratings/use-local-today'
import { focusFell } from '@/components/events/focus-fell'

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
//
// The answers, notes and goal values are compared with what the page last
// read, which is also what an untouched one shows. The one thing the card
// remembers of a save is `Unread`: what an answered save wrote, until the next
// read. When nothing says whether a save landed, the card stays as it is and
// sends nothing more until the page is reloaded (`UnsureSave`).
//
// A card left open past midnight keeps its day, names it as past and saves to
// it. Today opens on "Show today", or once nothing here is unsaved.

const MEASURES_FAILED = 'Checked in, but the goal values did not save. Try again.'
/** The server's answers after which something may be stored. */
const UNSURE_ERRORS: ReadonlySet<unknown> = new Set([
  CHECK_IN_SAVE_FAILED,
  MEASURES_SAVE_FAILED,
  RATING_SAVE_FAILED,
  NOTE_SAVE_FAILED,
  RATING_CLEAR_FAILED,
])
const NOTHING_NEW = 'Nothing new to save.'
const START_FAILED = 'Could not start the chat. Try again.'
const NO_TOKENS_MESSAGE = 'You are out of tokens, so Cy cannot chat right now.'
/** A pending button stays focusable (aria-disabled), so it has to look held, too. */
const PENDING_STYLE = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50'
// Large text on a phone: a long label takes a second line instead of the page's width.
const LONG_LABEL_STYLE = 'max-[20rem]:h-auto max-[20rem]:whitespace-normal max-[20rem]:min-h-12'

const ANSWER_OPTIONS = [
  { value: 'did', label: 'Did' },
  { value: 'didnt', label: "Didn't" },
] as const

/** The card's words for its day: today, yesterday, or one further back. */
interface DayWords {
  readonly headingPrefix: string
  readonly ratingLabel: string
  /** Names the day in the rating choices and the note's label. */
  readonly subject: string
  readonly noEvents: string
  readonly nothingAnswered: string
  readonly nothingRated: string
}

function dayWords(
  subject: string,
  named: string,
  headingPrefix: string,
  noEvents: string,
): DayWords {
  return {
    headingPrefix,
    ratingLabel: `How was ${subject}?`,
    subject,
    noEvents,
    nothingAnswered: `Rate ${named}, or choose Did or Didn't for an event.`,
    nothingRated: `Choose a rating for ${named}.`,
  }
}

const PAST_NO_EVENTS = 'Nothing on your calendar that day.'
const TODAY_WORDS = dayWords('today', 'today', 'Today · ', 'Nothing on your calendar today.')
const YESTERDAY_WORDS = dayWords('yesterday', 'yesterday', 'Yesterday · ', PAST_NO_EVENTS)
const EARLIER_WORDS = dayWords('this day', 'that day', '', PAST_NO_EVENTS)
/** By how many days have passed since the card's day; further back reads as the last. */
const WORDS_BY_AGE = [TODAY_WORDS, YESTERDAY_WORDS, EARLIER_WORDS] as const
/** Lines that name a day, so one raised before midnight is stale after it. */
const DAY_LINES: ReadonlySet<string> = new Set(
  WORDS_BY_AGE.flatMap((words) => [words.nothingAnswered, words.nothingRated]),
)

const NEW_DAY = "It's a new day."
const NEW_DAY_UNSAVED = `${NEW_DAY} Save this one first, then today opens.`

const SHOW_TODAY = 'Show today'
/** Beside the unsaved line, once a save of the held day was refused. */
const SHOW_TODAY_ANYWAY = 'Show today anyway'
/** On the day that opened after the one before it was saved. */
const EARLIER_SAVED = 'Saved. This is the new day.'

interface NewDayProps {
  readonly text: string | null
  /** The button's label, or null for no button. */
  readonly action: string | null
  readonly onAction: () => void
}

/** Under the heading. The line is always there, so what it comes to say is announced. */
function NewDay({ text, action, onAction }: NewDayProps): React.JSX.Element {
  return (
    <div className={cn(text === null ? 'sr-only' : 'flex flex-wrap items-center gap-x-3 gap-y-2')}>
      <p data-new-day aria-live="polite" className="text-sm">
        {text}
      </p>
      {action !== null && (
        <Button type="button" variant="outline" className="min-h-11" onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  )
}

interface Draft {
  readonly answer: DayAnswer | null
  readonly note: string
}

/** By event id, only the parts chosen or typed here: the rest shows the server's. */
type Drafts = Readonly<Record<string, Partial<Draft>>>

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

/** One event's value write: what it sends, and those values as typed. */
interface MeasureWrite {
  readonly eventId: string
  /** The answer the row shows, which its values hang off. */
  readonly answer: DayAnswer
  /** The note the row shows, stored in that same check-in. */
  readonly note: string
  readonly entries: readonly CheckInMeasureEntryInput[]
  readonly sent: MeasureDrafts
}

/** How one write ended: its failure message, null when it saved. */
interface WriteEnd<T> {
  readonly text: string | null
  readonly result: T | null
}

function isAnswer(value: string): value is DayAnswer {
  return value === 'did' || value === 'didnt'
}

/** Per event, what this page stored and has not read back yet. */
interface Unread {
  readonly parts: Drafts
  readonly measures: MeasureDraftsByEvent
}

const NOTHING_UNREAD: Unread = { parts: {}, measures: {} }

/** `over` on top of `base`, part by part within each event. */
function overlaid<T extends object>(
  base: Readonly<Record<string, T>>,
  over: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> {
  const merged = Object.entries(over).map(([eventId, parts]) => [
    eventId,
    { ...base[eventId], ...parts },
  ])
  return { ...base, ...Object.fromEntries(merged) }
}

function withUnread(base: Unread, over: Unread): Unread {
  return {
    parts: overlaid(base.parts, over.parts),
    measures: overlaid(base.measures, over.measures),
  }
}

/** What the page read. */
interface PageRead {
  readonly reflection: DayReflection
  readonly fields: FieldsByEvent
  readonly note: string | null
}

/** What is stored for each event: the page's last read under what was written since. */
function storedParts({ reflection }: PageRead, unread: Unread): Drafts {
  const read = reflection.events.map(({ id, answer, note }) => [id, { answer, note }])
  return overlaid(Object.fromEntries(read), unread.parts)
}

function trimmedNote(parts: Partial<Draft>): Partial<Draft> {
  return parts.note === undefined ? parts : { ...parts, note: parts.note.trim() }
}

/** The parts of `to` that differ from `from`; a space around a note is no difference. */
function changedParts(from: Partial<Draft> = {}, to: Partial<Draft> = {}): Partial<Draft> {
  return changedValues(trimmedNote(from), trimmedNote(to))
}

/**
 * The edits a newer read leaves: a part that was no change from what was stored
 * before (saved here, put back, or a space around it) gives way where the
 * stored value moved, and every other one stays.
 */
function keptParts(drafts: Drafts, before: Drafts, now: Drafts): Drafts {
  return Object.fromEntries(
    Object.entries(drafts).map(([eventId, parts]) => {
      const edited = changedParts(before[eventId], parts)
      // An event that left the day has nothing stored, so what it had has moved.
      const same = trimmedNote({ ...now[eventId] })
      const was = trimmedNote({ ...before[eventId] })
      const kept = (Object.keys(parts) as (keyof Draft)[]).filter(
        (part) => part in edited || same[part] === was[part],
      )
      return [eventId, Object.fromEntries(kept.map((part) => [part, parts[part]]))]
    }),
  )
}

/** `keptParts` for goal values. */
function keptMeasures(
  drafts: MeasureDraftsByEvent,
  before: PageRead,
  unread: Unread,
  now: PageRead,
): MeasureDraftsByEvent {
  const kept = (eventId: string, id: string, draft: MeasureDraft): boolean => {
    const was = before.fields[eventId]?.find((field) => field.id === id)
    if (was === undefined) return true
    const saved = { [id]: unread.measures[eventId]?.[id] ?? was.initial }
    if (measureDraftsDirty([was], { [id]: draft }, saved)) return true
    const is = now.fields[eventId]?.find((field) => field.id === id)
    if (is === undefined) return false
    const read = { [id]: is.initial }
    // Both ways: a blank value differs from nothing.
    return !measureDraftsDirty([is], read, saved) && !measureDraftsDirty([is], saved, read)
  }
  return Object.fromEntries(
    Object.entries(drafts).map(([eventId, byMeasure]) => [
      eventId,
      Object.fromEntries(
        Object.entries(byMeasure).filter(([id, draft]) => kept(eventId, id, draft)),
      ),
    ]),
  )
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
      className="-ml-3 min-h-11 gap-2 px-3 max-[20rem]:h-auto max-[20rem]:whitespace-normal"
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
  reflection: readNow,
  canTalkToCy,
  note: noteNow = null,
  measureFields: fieldsNow = NO_MEASURE_FIELDS,
}: DayCheckInProps): React.JSX.Element {
  const router = useRouter()
  // Every read of the page is a new `reflection`.
  const [lastRead, setLastRead] = React.useState<PageRead>({
    reflection: readNow,
    fields: fieldsNow,
    note: noteNow,
  })
  // Nothing says whether a save landed. It ends with the page; a read that
  // comes by itself changes nothing on the card. The ref closes the gap before
  // the state re-renders.
  const [unsure, setUnsure] = React.useState(false)
  const unsureRef = React.useRef(false)
  // Something here is unsaved, or being saved: a read of the next day waits.
  const [unsaved, setUnsaved] = React.useState(false)
  // "Show today anyway" was pressed: the next read opens over what is unsaved.
  const [leaving, setLeaving] = React.useState(false)
  const held = unsure || (unsaved && !leaving && readNow.date !== lastRead.reflection.date)
  const pageRead: PageRead = held
    ? lastRead
    : { reflection: readNow, fields: fieldsNow, note: noteNow }
  const { reflection, fields: measureFields, note } = pageRead
  const listId = React.useId()
  const headingId = React.useId()
  const errorId = React.useId()
  const editable = answerableEvents(reflection)
  // Only the user's own edits live in state; an untouched row always reads the
  // current props, so a newer read shows through.
  const [drafts, setDrafts] = React.useState<Drafts>({})
  // Goal values per event, the edited ones only.
  const [measureDrafts, setMeasureDrafts] = React.useState<MeasureDraftsByEvent>({})
  const [unread, setUnread] = React.useState<Unread>(NOTHING_UNREAD)
  const dayOpened = lastRead.reflection.date !== reflection.date
  if (lastRead.reflection !== reflection) {
    const dropped = leaving && dayOpened
    setLastRead(pageRead)
    setLeaving(false)
    setDrafts(
      dropped
        ? {}
        : keptParts(drafts, storedParts(lastRead, unread), storedParts(pageRead, NOTHING_UNREAD)),
    )
    setMeasureDrafts(dropped ? {} : keptMeasures(measureDrafts, lastRead, unread, pageRead))
    setUnread(NOTHING_UNREAD)
  }
  const stored = storedParts(pageRead, unread)
  // The rating follows the same rule; an edit for another date (the day turned
  // over under an open page) is ignored rather than saved against today.
  const [ratingDraft, setRatingDraft] = React.useState<RatingEdit | null>(null)
  const [ratingSaved, setRatingSaved] = React.useState<RatingEdit | null>(null)
  // A save landed on this page, so "Saved." holds even after clearing the rating.
  const [savedHere, setSavedHere] = React.useState(false)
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

  // The date of a day saved here once it was over: the day that opens next says so.
  const [savedPast, setSavedPast] = React.useState<string | null>(null)
  // The last save sent from a day that is over failed: it may never be taken.
  const [refusedPast, setRefusedPast] = React.useState(false)

  // A new day starts with nothing saved, raised or opened here.
  if (dayOpened) {
    setSavedHere(false)
    setError(null)
    setRevealed(false)
    setNoteStatus(null)
  }

  const { date } = reflection
  // The browser counts midnights since the last read, held or shown.
  const age = daysBefore(date, useLocalToday(readNow.date, readNow))
  const words = WORDS_BY_AGE[Math.min(age, WORDS_BY_AGE.length - 1)]!
  const isPast = age > 0
  const headingRef = React.useRef<HTMLHeadingElement>(null)
  // The button that opened today, or saved the day before it, can go with that
  // day, so focus goes on to the heading.
  const pressedOnPast = React.useRef(false)
  React.useEffect(() => {
    if (isPast || !pressedOnPast.current) return
    pressedOnPast.current = false
    if (focusFell()) headingRef.current!.focus()
  }, [isPast])

  function readAgain(): void {
    React.startTransition(() => router.refresh())
  }

  function showToday(): void {
    pressedOnPast.current = true
    readAgain()
  }

  /** Opens today over what is unsaved here, which was refused. */
  function showTodayAnyway(): void {
    pressedOnPast.current = true
    setLeaving(true)
    setSavedPast(null)
    if (!held) readAgain()
  }

  /** A save landed on a day that is over: today opens with the next read. */
  function pastSaved(): void {
    if (!isPast) return
    pressedOnPast.current = true
    setSavedPast(date)
    setRefusedPast(false)
  }

  function ratingOf(edit: RatingEdit | null): DayRating | null {
    return edit !== null && edit.date === date ? edit.value : reflection.rating
  }
  const rating = ratingOf(ratingDraft)
  const storedRating = ratingOf(ratingSaved)
  const ratingDirty = rating !== storedRating
  const waiting = pending || noteSaving || unsure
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
    return measureDraftsDirty(fieldsOf(event), edited, unread.measures[event.id] ?? NO_DRAFTS)
  }
  /** What an event's row shows: its edits over what is stored. */
  function shownFor({ id, answer, note: text }: DayReflectionEvent): Draft {
    return { answer, note: text, ...unread.parts[id], ...drafts[id] }
  }
  /** All that a save sends of an event's answer and note. */
  function changesOf(event: DayReflectionEvent): Partial<Draft> {
    return changedParts(stored[event.id], drafts[event.id])
  }

  const dirty =
    ratingDirty ||
    noteDirty ||
    editable.some((e) => Object.keys(changesOf(e)).length > 0 || measuresDirty(e))
  const unsavedNow = dirty || pending || noteSaving
  if (unsavedNow !== unsaved) setUnsaved(unsavedNow)
  if (refusedPast && !isPast) setRefusedPast(false)
  const earlierSaved = savedPast !== null && savedPast !== date
  // Said once: the first change on the new day ends it.
  if (earlierSaved && !dayOpened && (dirty || savedHere)) setSavedPast(null)
  // Read only when nothing is changed: what is shown is then what is stored.
  const anySaved =
    savedHere || storedRating !== null || editable.some((e) => shownFor(e).answer !== null)
  // An edit made since is new; an unclear save has its own message in the alert's place.
  const staleLine =
    error !== null &&
    DAY_LINES.has(error.text) &&
    error.text !== words.nothingAnswered &&
    error.text !== words.nothingRated
  const newDayText = ((): string | null => {
    if (unsure) return null
    if (isPast) return dirty ? NEW_DAY_UNSAVED : NEW_DAY
    return earlierSaved ? EARLIER_SAVED : null
  })()
  const newDayAction = ((): string | null => {
    if (!isPast || unsure) return null
    if (!dirty) return SHOW_TODAY
    return refusedPast && !pending && !noteSaving ? SHOW_TODAY_ANYWAY : null
  })()
  const shownError = unsure || staleLine || (dirty && error?.text === NOTHING_NEW) ? null : error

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
        unread.measures[event.id] ?? NO_DRAFTS,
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
      const ids = changed.entries.map((entry) => entry.measureId)
      const values = Object.fromEntries(Object.entries(sent).filter(([id]) => ids.includes(id)))
      writes.push({
        eventId: event.id,
        answer: draft.answer,
        note: draft.note,
        entries: changed.entries,
        sent: values,
      })
    }
    return writes
  }

  function markUnsure(): void {
    unsureRef.current = true
    setUnsure(true)
  }

  /** One write's failure message, null when it saved. */
  async function sendWrite<T extends ActionResult>(
    write: Promise<T>,
    fallback: string,
  ): Promise<WriteEnd<T>> {
    // A thrown action (network) reads as a failed save, never a crash.
    const result = await write.catch((error: unknown) => {
      if (mayBeStored(error)) markUnsure()
      return noticeThen(null)(error)
    })
    if (result !== null && 'error' in result && UNSURE_ERRORS.has(result.error)) markUnsure()
    return { text: failureText(result, fallback), result }
  }

  /** Holds what an answered save stored until the page is read again. */
  function noteStored(stored: Partial<Unread>): void {
    setUnread((prev) => withUnread(prev, { ...NOTHING_UNREAD, ...stored }))
  }

  /** Writes the day's rating (null clears it); null on success, else the message. */
  async function writeRating(): Promise<string | null> {
    const write: Promise<ActionResult> =
      rating === null ? clearDayRating({ date }) : setDayRating({ date, rating })
    return (await sendWrite(write, RATING_SAVE_FAILED)).text
  }

  /** One write per event, each marked saved on its own; the first failure's message, else null. */
  async function writeMeasures(writes: readonly MeasureWrite[]): Promise<Failure | null> {
    const failures = await Promise.all(
      writes.map(async ({ eventId, answer, note, entries, sent }) => {
        const { text, result } = await sendWrite(
          logCheckInMeasures({ eventId, entries }),
          MEASURES_FAILED,
        )
        if (text === null) {
          noteStored({ measures: { [eventId]: sent } })
          return null
        }
        // No check-in is stored any more, so the answer and note shown are
        // changes to save, unless others were made meanwhile.
        if (text === CHECK_IN_FIRST_ERROR) {
          noteStored({ parts: { [eventId]: { answer: null, note: '' } } })
          setDrafts((prev) => overlaid({ [eventId]: { answer, note } }, prev))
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
    setDrafts((prev) => overlaid(prev, { [event.id]: change }))
  }

  /** Why there is nothing to send: the save is unchanged, or nothing is chosen yet. */
  function nothingToSave(answered: boolean): string {
    if (answered || rating !== null) return NOTHING_NEW
    return editable.length > 0 ? words.nothingAnswered : words.nothingRated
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
    const write = writeRating()
    // The field is told, so text typed while this is in flight and saved on
    // going away goes with the new rating, not the one being replaced, and
    // with nothing after a clear; a clear that lands also empties the text the
    // field holds now.
    noteField.current?.carry(rating, write)
    return write
  }

  /** Saves the answered drafts, a changed rating and typed note text; true on success, else the error is shown. */
  async function persist(): Promise<boolean> {
    const current = editable.map((e) => ({ event: e, draft: shownFor(e) }))
    const orphan = current.find(({ draft }) => draft.answer === null && draft.note.trim() !== '')
    if (orphan !== undefined) {
      showError(`Choose Did or Didn't for “${orphan.event.title}” to keep its note.`, null, true)
      return false
    }
    const values = measureWrites(current)
    if (values === null) return false
    // An entry names only what changed here, so an answer or note saved on
    // another device since this page opened is kept.
    const parts = Object.fromEntries(
      editable
        .map((e) => [e.id, changesOf(e)] as const)
        .filter(([, p]) => Object.keys(p).length > 0),
    )
    const entries = Object.entries(parts).map(([eventId, changes]) => ({ eventId, ...changes }))
    const row = rowWrite()
    if (entries.length === 0 && values.length === 0 && row === null) {
      const text = nothingToSave(current.some(({ draft }) => draft.answer !== null))
      // Nothing answered points at the rows, so they are shown for the moment.
      showError(text, null, text === words.nothingAnswered)
      // What is shown may have been changed elsewhere since it was read.
      if (text === NOTHING_NEW) router.refresh()
      return false
    }
    // The answers and the rating are independent: each write that lands is
    // marked saved, so a retry resends only what failed. The goal values need
    // the answers' check-in rows, so they go once the answers saved; when only
    // values changed, the answers are not resent.
    const writes: Promise<Failure | null>[] = []
    if (entries.length > 0 || values.length > 0) {
      const answers =
        entries.length === 0
          ? Promise.resolve(null)
          : sendWrite(saveDayCheckInChanges({ entries }), CHECK_IN_SAVE_FAILED).then(({ text }) => {
              if (text !== null) return plainFailure(text)
              noteStored({ parts })
              return null
            })
      writes.push(answers.then((failure) => failure ?? writeMeasures(values)))
    }
    if (row !== null) {
      writes.push(
        row.then((failure) => {
          if (failure !== null) return plainFailure(failure)
          // An unchanged rating is not this save's: the server keeps its own.
          if (ratingDirty) setRatingSaved({ date, value: rating })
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
      setRefusedPast(isPast)
      return false
    }
    setSavedHere(true)
    setError(null)
    // Not every write reads the page again, and today opens once this is saved.
    pastSaved()
    if (isPast) readAgain()
    return true
  }

  function run(task: () => Promise<void>): void {
    if (busy.current || noteSavingRef.current || unsureRef.current) return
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
    if (failure !== null) {
      showError(failure)
      setRefusedPast(isPast)
      return
    }
    setNoteStatus(NOTE_SAVED)
    setError(null)
    pastSaved()
  }

  const answerCounts = reflection.events.reduce<AnswerCounts>(
    (counts, event) => {
      const answer = event.sessionCheckIn ? event.answer : shownFor(event).answer
      return {
        did: counts.did + (answer === 'did' ? 1 : 0),
        didnt: counts.didnt + (answer === 'didnt' ? 1 : 0),
      }
    },
    { did: 0, didnt: 0 },
  )

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <h2 ref={headingRef} id={headingId} tabIndex={-1} className="text-lg font-semibold">
        {words.headingPrefix}
        {reflection.dayLabel}
      </h2>
      <NewDay
        text={newDayText}
        action={newDayAction}
        onAction={dirty ? showTodayAnyway : showToday}
      />
      {reflection.events.length === 0 ? (
        <p className="text-muted-foreground text-sm">{words.noEvents}</p>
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
              const draft = shownFor(event)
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
                        invalidId={shownError?.eventId === event.id ? shownError.measureId : null}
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
        <p className="text-sm font-medium">{words.ratingLabel}</p>
        <RatingChoice
          label={words.ratingLabel}
          subject={words.subject}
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
          subject={words.subject}
          busy={pending}
          unsure={unsure}
          unsureRef={unsureRef}
          onUnsure={markUnsure}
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
            className={cn(PENDING_STYLE, LONG_LABEL_STYLE)}
            onClick={talkToCy}
          >
            Talk it through with Cy
          </Button>
        )}
        <p aria-live="polite" className="text-sm">
          {(pending || !unsure) && <SaveStatus pending={pending} saved={anySaved && !dirty} />}
        </p>
        {/* Always mounted so it is a live region before text arrives; keyed so the
            same message twice is a new node, announced again. */}
        {unsure ? (
          <UnsureSave />
        ) : (
          <p
            id={errorId}
            role="alert"
            className="text-destructive-text w-full text-sm empty:hidden"
          >
            {shownError !== null && <span key={shownError.id}>{shownError.text}</span>}
          </p>
        )}
      </div>
    </section>
  )
}
