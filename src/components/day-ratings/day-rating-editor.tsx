'use client'

import * as React from 'react'
import { Button, Label, Textarea } from '@/lib/ui'
import { MAX_DAY_NOTE_LENGTH, type DayRating } from '@/lib/day-rating'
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

const SAVE_FAILED = 'Failed to save rating'
const CLEAR_FAILED = 'Failed to clear rating'
const NOTE_FAILED = 'Failed to save note'
const NOTE_HINT = 'Only you can see it. Clearing the rating removes the note.'
const NOTE_ROWS = 3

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
  if (!saving && note !== seenNote) {
    setSeenNote(note)
    setDraft(note ?? '')
  }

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
        const text = typeof result?.error === 'string' ? result.error : failed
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
        if (saved) setDraft('')
        else setPick(previous)
      })
      return
    }
    run(setDayRating({ date, rating: value }), 'Rating saved.', SAVE_FAILED, (saved) => {
      if (!saved) setPick(previous)
    })
  }

  function saveNote(current: DayRating): void {
    if (savingRef.current) return
    // The typed text stays in the field whether or not the save lands.
    run(setDayRating({ date, rating: current, note: draft }), 'Note saved.', NOTE_FAILED, () => {})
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            aria-busy={saving}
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
