'use client'

import * as React from 'react'
import { Button, Label, Textarea } from '@/lib/ui'
import { MAX_DAY_NOTE_LENGTH, dayNoteSchema, type DayRating } from '@/lib/day-rating'
import { setDayRating } from '@/server/actions/day-ratings'

// The optional private note beside a day's 1-5 rating: the field every surface
// that rates a day shares (the Your days sheet, the yesterday card, the Today
// card, the calendar's evening card). The note lives on the rating's row, so a
// day with no rating shows no field and writes nothing; "Save note" sends the
// text with the rating shown. Unsaved text is never lost by leaving: when the
// field goes away (its sheet closes, the page changes) a note that differs from
// the saved one is saved.
//
// It has no live region of its own: the host has one status line and one alert,
// and is told when a save starts and how it landed. The host stays mounted
// around a cleared rating (`rating` null), so the save made on going away never
// brings a cleared day back.

/** The line a host announces once a note save landed. */
export const NOTE_SAVED = 'Note saved.'

const NOTE_FAILED = 'Failed to save note'
const NOTE_HINT = 'Only you can see it. Clearing the rating removes the note.'
const NOTE_ROWS = 3
/** The characters-left line appears once this few (or fewer) remain. */
export const NOTE_COUNT_SHOWN_FROM = 100

/** A note this field sent: in flight, or saved and not yet echoed by the server. */
interface SentNote {
  readonly note: string | null
}

/** What the field holds at its last render, for the save made as it goes away. */
interface Latest {
  readonly date: string
  readonly rating: DayRating | null
  readonly draft: string
  /** The note the server holds, as far as this field knows. */
  readonly saved: string | null
}

function charactersLeft(draft: string): string | null {
  const left = MAX_DAY_NOTE_LENGTH - draft.length
  if (left > NOTE_COUNT_SHOWN_FROM) return null
  return `${left} ${left === 1 ? 'character' : 'characters'} left`
}

/** The server's reason when it gave one (a message, or the note's field error). */
function failureText(error: unknown): string {
  if (typeof error === 'string') return error
  const fields = (error as { fieldErrors?: { note?: readonly unknown[] } }).fieldErrors
  const noteError = fields?.note?.[0]
  return typeof noteError === 'string' ? noteError : NOTE_FAILED
}

export interface DayNoteFieldProps {
  /** The local date, `YYYY-MM-DD`; the server refuses one out of its window. */
  readonly date: string
  /** The day's rating as its host shows it; null hides the field and writes nothing. */
  readonly rating: DayRating | null
  /** The day's saved private note, if any. */
  readonly note: string | null
  /** The day the label names: "Note for <subject> (optional)". */
  readonly subject: string
  /** The host is writing this day (its rating): "Save note" waits. */
  readonly busy?: boolean
  /** Counts the times the host cleared the day's rating, which removes the note. */
  readonly cleared?: number
  /** A note save started. */
  readonly onSaving: () => void
  /** That save landed: null when it saved, else the message to show. */
  readonly onSaved: (failure: string | null) => void
}

export function DayNoteField({
  date,
  rating,
  note,
  subject,
  busy = false,
  cleared = 0,
  onSaving,
  onSaved,
}: DayNoteFieldProps): React.JSX.Element | null {
  const noteId = React.useId()
  const noteHintId = React.useId()
  const [saving, setSaving] = React.useState(false)
  // The text in the field. The server's note replaces it only when that note
  // itself changes (this field's own save, or an edit elsewhere), so a refresh
  // that brings the same note never wipes what is being typed.
  const [draft, setDraft] = React.useState(note ?? '')
  const [seenNote, setSeenNote] = React.useState(note)
  // This field's own saved note, until the server's note moves: its echo must
  // not replace what has been typed since.
  const [ownNote, setOwnNote] = React.useState<SentNote | null>(null)
  // The note went with its rating's row: the field empties, and the server's
  // echo of that removal is this field's own.
  const [seenCleared, setSeenCleared] = React.useState(cleared)
  if (cleared !== seenCleared) {
    setSeenCleared(cleared)
    setDraft('')
    setOwnNote({ note: null })
  }
  const waiting = saving || busy
  // Held while a write is in flight; judged when it lands.
  if (!waiting && note !== seenNote) {
    setSeenNote(note)
    if (ownNote?.note !== note) setDraft(note ?? '')
    setOwnNote(null)
  }
  // The note text of a save in flight, so going away mid-save does not send it twice.
  const sending = React.useRef<SentNote | null>(null)
  const latest = React.useRef<Latest>({ date, rating, draft, saved: note })
  React.useEffect(() => {
    latest.current = { date, rating, draft, saved: ownNote !== null ? ownNote.note : note }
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

  // No in-flight guard: "Save note" is disabled while a write runs, and React
  // applies that before the next press can arrive.
  function save(current: DayRating): void {
    // The typed text stays in the field whether or not the save lands. Text the
    // schema refuses still goes to the server, whose reason is then shown.
    const parsed = dayNoteSchema.safeParse(draft)
    const sent = parsed.success ? { note: parsed.data } : null
    sending.current = sent
    setSaving(true)
    onSaving()
    // A thrown action (network) reads as a failed write, never a crash.
    void setDayRating({ date, rating: current, note: draft })
      .catch(() => null)
      .then((result: { data: unknown } | { error: unknown } | null) => {
        sending.current = null
        setSaving(false)
        if (result === null) return onSaved(NOTE_FAILED)
        if ('error' in result) return onSaved(failureText(result.error))
        setOwnNote(sent)
        onSaved(null)
      })
  }

  if (rating === null) return null
  return (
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
        aria-busy={waiting}
        disabled={waiting}
        onClick={() => save(rating)}
      >
        Save note
      </Button>
    </div>
  )
}
