'use client'

import * as React from 'react'
import { Button, Label, Textarea } from '@/lib/ui'
import { MAX_DAY_NOTE_LENGTH, dayNoteSchema, type DayRating } from '@/lib/day-rating'
import { clearDayRating, setDayRating } from '@/server/actions/day-ratings'
import { RatingChoice } from './rating-choice'

// One day's 1-5 rating, saved on tap and clearable (cybond-specs#34): the
// Your days sheet and the yesterday card share it. One write in flight at a
// time; a failure puts the previous rating back and shows the error.
//
// Once the day has a rating, its optional private note sits beside it: the note
// lives on the rating's row, so there is none without a rating and clearing the
// rating removes it. A rating tap sends no `note` field (the server then leaves
// the saved note alone); "Save note" sends the text with the rating shown.
// Unsaved text is never lost by closing: when the editor goes away (its sheet
// closes, the page changes) a note that differs from the saved one is saved.

const SAVE_FAILED = 'Failed to save rating'
const CLEAR_FAILED = 'Failed to clear rating'
const NOTE_FAILED = 'Failed to save note'
const NOTE_HINT = 'Only you can see it. Clearing the rating removes the note.'
const NOTE_ROWS = 3
/** The characters-left line appears once this few (or fewer) remain. */
export const NOTE_COUNT_SHOWN_FROM = 100

/** A note this editor sent: in flight, or saved and not yet echoed by the server. */
interface SentNote {
  readonly note: string | null
}

/** What the editor holds at its last render, for the save made as it goes away. */
interface Latest {
  readonly date: string
  readonly rating: DayRating | null
  readonly draft: string
  /** The note the server holds, as far as this editor knows. */
  readonly saved: string | null
}

function charactersLeft(draft: string): string | null {
  const left = MAX_DAY_NOTE_LENGTH - draft.length
  if (left > NOTE_COUNT_SHOWN_FROM) return null
  return `${left} ${left === 1 ? 'character' : 'characters'} left`
}

/** The server's reason when it gave one (a message, or the note's field error). */
function failureText(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error
  const fields = (error as { fieldErrors?: { note?: readonly unknown[] } }).fieldErrors
  const noteError = fields?.note?.[0]
  return typeof noteError === 'string' ? noteError : fallback
}

/** A tapped (or cleared) rating, shown until the server's own value moves elsewhere. */
interface RatingPick {
  readonly value: DayRating | null
}

interface ShownError {
  readonly id: number
  readonly text: string
}

type WriteResult = { data: unknown } | { error: unknown }

export interface DayRatingEditorProps {
  /** The local date, `YYYY-MM-DD`; the server refuses one out of its window. */
  readonly date: string
  /** The day's saved rating, if any. */
  readonly rating: DayRating | null
  /** The day's saved private note, if any. */
  readonly note: string | null
  /** The radio group's accessible name, shown above it. */
  readonly label: string
  /** The day each rating names: "Rate <subject> N of 5". */
  readonly subject: string
}

export function DayRatingEditor({
  date,
  rating,
  note,
  label,
  subject,
}: DayRatingEditorProps): React.JSX.Element {
  const noteId = React.useId()
  const noteHintId = React.useId()
  const [pick, setPick] = React.useState<RatingPick | null>(null)
  const [saving, setSaving] = React.useState(false)
  // The ref closes the gap before `saving` re-renders, so two quick taps never race.
  const savingRef = React.useRef(false)
  const [status, setStatus] = React.useState<string | null>(null)
  const [error, setError] = React.useState<ShownError | null>(null)
  const shown = pick !== null ? pick.value : rating
  // A changed server value that is not this editor's own write (cleared or
  // changed from another surface) wins: drop the pick and its status so a stale
  // "Rating saved." never outlives it. Held while a write is in flight; judged
  // when it lands. The editor's own revalidated save equals the pick, so it stays.
  const [seen, setSeen] = React.useState(rating)
  if (!saving && rating !== seen) {
    setSeen(rating)
    if (pick?.value !== rating) {
      setPick(null)
      setStatus(null)
      setError(null)
    }
  }

  // The text in the note field. The server's note replaces it only when that
  // note itself changes (this editor's own save, or an edit elsewhere), so a
  // refresh that brings the same note never wipes what is being typed.
  const [draft, setDraft] = React.useState(note ?? '')
  const [seenNote, setSeenNote] = React.useState(note)
  // This editor's own saved note, until the server's note moves: its echo must
  // not replace what has been typed since.
  const [ownNote, setOwnNote] = React.useState<SentNote | null>(null)
  if (!saving && note !== seenNote) {
    setSeenNote(note)
    if (ownNote?.note !== note) setDraft(note ?? '')
    setOwnNote(null)
  }
  // The note text of a save in flight, so going away mid-save does not send it twice.
  const sending = React.useRef<SentNote | null>(null)
  const latest = React.useRef<Latest>({ date, rating: shown, draft, saved: note })
  React.useEffect(() => {
    latest.current = { date, rating: shown, draft, saved: ownNote !== null ? ownNote.note : note }
  })
  // Going away (the sheet closes, the page changes) with unsaved text saves it.
  React.useEffect(() => {
    const held = latest
    const inFlight = sending
    return () => {
      const last = held.current
      const parsed = dayNoteSchema.safeParse(last.draft)
      if (last.rating === null || !parsed.success) return
      const known = inFlight.current !== null ? inFlight.current.note : last.saved
      if (parsed.data === known) return
      const request = setDayRating({ date: last.date, rating: last.rating, note: last.draft })
      // Nothing is left to show a failure in; it must not surface as an unhandled rejection.
      void request.catch(() => null)
    }
  }, [])

  /** Runs one write (never two at once), then says how it went. */
  function run(
    request: Promise<WriteResult>,
    done: string,
    failed: string,
    after: (saved: boolean) => void,
  ): void {
    savingRef.current = true
    setSaving(true)
    setStatus(null)
    // A thrown action (network) reads as a failed write, never a crash.
    void request
      .catch(() => null)
      .then((result) => {
        savingRef.current = false
        setSaving(false)
        const saved = result !== null && !('error' in result)
        after(saved)
        if (saved) {
          setStatus(done)
          setError(null)
          return
        }
        const text = result === null ? failed : failureText(result.error, failed)
        setError((prev) => ({ id: (prev?.id ?? 0) + 1, text }))
      })
  }

  function write(value: DayRating | null): void {
    if (savingRef.current) return
    const previous = pick
    setPick({ value })
    if (value === null) {
      // The note goes with its rating's row.
      run(clearDayRating({ date }), 'Rating cleared.', CLEAR_FAILED, (saved) => {
        if (!saved) return setPick(previous)
        setDraft('')
        setOwnNote({ note: null })
      })
      return
    }
    run(setDayRating({ date, rating: value }), 'Rating saved.', SAVE_FAILED, (saved) => {
      if (!saved) setPick(previous)
    })
  }

  // No in-flight guard: "Save note" is disabled while a write runs, and React
  // applies that before the next press can arrive.
  function saveNote(current: DayRating): void {
    // The typed text stays in the field whether or not the save lands. Text the
    // schema refuses still goes to the server, whose reason is then shown.
    const parsed = dayNoteSchema.safeParse(draft)
    const sent = parsed.success ? { note: parsed.data } : null
    sending.current = sent
    run(
      setDayRating({ date, rating: current, note: draft }),
      'Note saved.',
      NOTE_FAILED,
      (saved) => {
        sending.current = null
        if (saved) setOwnNote(sent)
      },
    )
  }

  return (
    <div className="space-y-1">
      {/* Visible prompt; the group carries the same text as its accessible name. */}
      <p aria-hidden="true" className="text-sm font-medium">
        {label}
      </p>
      <RatingChoice
        label={label}
        subject={subject}
        value={shown}
        onChange={write}
        onClear={() => write(null)}
        busy={saving}
      />
      {shown !== null && (
        <div className="space-y-1 pt-2">
          <Label htmlFor={noteId} className="text-sm">
            Note for {subject} (optional)
          </Label>
          <Textarea
            id={noteId}
            aria-describedby={noteHintId}
            maxLength={MAX_DAY_NOTE_LENGTH}
            rows={NOTE_ROWS}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <p id={noteHintId} className="text-muted-foreground text-sm">
            {NOTE_HINT}
          </p>
          {/* Always mounted, so it is a live region before the count first shows. */}
          <p
            data-note-count=""
            aria-live="polite"
            className="text-muted-foreground text-sm empty:hidden"
          >
            {charactersLeft(draft)}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            aria-busy={saving}
            disabled={saving}
            onClick={() => saveNote(shown)}
          >
            Save note
          </Button>
        </div>
      )}
      <p aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
        {status}
      </p>
      {/* Always mounted so it is a live region before text arrives; keyed so the
          same message twice is a new node, announced again. */}
      <p role="alert" className="text-destructive-text text-sm empty:hidden">
        {error !== null && <span key={error.id}>{error.text}</span>}
      </p>
    </div>
  )
}
