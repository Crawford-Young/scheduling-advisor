import * as React from 'react'
import type { DayRating } from '@/lib/day-rating'
import { clearDayRating, setDayRating } from '@/server/actions/day-ratings'
import { NOTE_SAVED, trackDayWrite } from './day-note-field'
import { noticeThen } from '@/lib/action-error-notice'

// One day's 1-5 rating saved on tap (cybond-specs#34): the one implementation
// behind DayRatingEditor (the Your days sheet and the yesterday card) and the
// calendar's evening card, CheckInPrompt (#239). One write in flight at a time;
// a failure puts the previous pick back and shows the error. The day's note
// field shares the host's status line and alert, so its save is reported here
// too, and a rating write and a note save never run at once.

const RATING_SAVED = 'Rating saved.'
const RATING_CLEARED = 'Rating cleared.'
const SAVE_FAILED = 'Failed to save rating'
const CLEAR_FAILED = 'Failed to clear rating'

/**
 * Calls `onMove` with the server's rating each time it moves while nothing is
 * being written; a move seen during a write is judged once the write lands.
 * The host decides whether the new value is its own write coming back.
 */
export function useServerRatingMove(
  rating: DayRating | null,
  writing: boolean,
  onMove: (rating: DayRating | null) => void,
): void {
  const [seen, setSeen] = React.useState(rating)
  if (!writing && rating !== seen) {
    setSeen(rating)
    onMove(rating)
  }
}

/** A tapped (or cleared) rating, shown until the server's own value moves elsewhere. */
interface Tap {
  readonly value: DayRating | null
}

interface ShownRatingError {
  readonly id: number
  readonly text: string
}

interface WriteOk {
  readonly data: unknown
}

interface WriteFailure {
  readonly error: unknown
}

type WriteResult = WriteOk | WriteFailure

export interface RatingPick {
  /** The rating to show: the last tap, else the server's. */
  readonly shown: DayRating | null
  /** A rating write is in flight. */
  readonly saving: boolean
  /** A rating write or a note save is in flight. */
  readonly busy: boolean
  /** The polite status line: "Rating saved.", "Rating cleared." or "Note saved.". */
  readonly status: string | null
  readonly error: ShownRatingError | null
  /** Counts the clears that landed, each of which took the day's note with it. */
  readonly cleared: number
  /** Saves a rating, or clears the day with null; a tap during any write is ignored. */
  readonly rate: (value: DayRating | null) => void
  /** For the note field's `onSaving`. */
  readonly noteSaveStarted: () => void
  /** For the note field's `onSaved`. */
  readonly noteSaveLanded: (failure: string | null) => void
  /** For the note field's `onEdited`: "Note saved." no longer speaks for the text. */
  readonly noteEdited: () => void
}

export function useRatingPick(date: string, rating: DayRating | null): RatingPick {
  const [tap, setTap] = React.useState<Tap | null>(null)
  const [saving, setSaving] = React.useState(false)
  // The refs close the gap before the state re-renders, so two quick taps never race.
  const savingRef = React.useRef(false)
  const [noteSaving, setNoteSaving] = React.useState(false)
  const noteSavingRef = React.useRef(false)
  const [status, setStatus] = React.useState<string | null>(null)
  const [error, setError] = React.useState<ShownRatingError | null>(null)
  const [cleared, setCleared] = React.useState(0)
  const busy = saving || noteSaving
  // A changed server value that is not this host's own write (cleared or
  // changed from another surface) wins: drop the tap and its status so a stale
  // "Rating saved." never outlives it. The host's own revalidated save equals
  // the tap, so it stays.
  useServerRatingMove(rating, busy, (server) => {
    if (tap?.value === server) return
    setTap(null)
    setStatus(null)
    setError(null)
  })

  function showError(text: string): void {
    setError((prev) => ({ id: (prev?.id ?? 0) + 1, text }))
  }

  /** Runs one write of `value` (null clears the day), then says how it went. */
  function run(
    value: DayRating | null,
    request: Promise<WriteResult>,
    done: string,
    failed: string,
    after: (saved: boolean) => void,
  ): void {
    savingRef.current = true
    setSaving(true)
    setStatus(null)
    // A thrown action (network) reads as a failed write, never a crash.
    const landed = request.catch(noticeThen(null)).then((result) => {
      savingRef.current = false
      setSaving(false)
      const saved = result !== null && !('error' in result)
      after(saved)
      if (saved) {
        setStatus(done)
        setError(null)
      } else {
        showError(typeof result?.error === 'string' ? result.error : failed)
      }
      return saved
    })
    // The note field shows the tap as the day's rating before the server took
    // it: a note saved as the field goes away waits for this write and goes out
    // with the rating the server holds once it lands.
    trackDayWrite(date, value, tap !== null ? tap.value : rating, landed)
  }

  function rate(value: DayRating | null): void {
    if (savingRef.current || noteSavingRef.current) return
    const previous = tap
    setTap({ value })
    if (value === null) {
      // The note goes with its rating's row.
      run(null, clearDayRating({ date }), RATING_CLEARED, CLEAR_FAILED, (saved) => {
        if (!saved) return setTap(previous)
        setCleared((count) => count + 1)
      })
      return
    }
    run(value, setDayRating({ date, rating: value }), RATING_SAVED, SAVE_FAILED, (saved) => {
      if (!saved) setTap(previous)
    })
  }

  function noteSaveStarted(): void {
    noteSavingRef.current = true
    setNoteSaving(true)
    setStatus(null)
  }

  function noteSaveLanded(failure: string | null): void {
    noteSavingRef.current = false
    setNoteSaving(false)
    if (failure !== null) return showError(failure)
    setStatus(NOTE_SAVED)
    setError(null)
  }

  function noteEdited(): void {
    setStatus((line) => (line === NOTE_SAVED ? null : line))
  }

  return {
    shown: tap !== null ? tap.value : rating,
    saving,
    busy,
    status,
    error,
    cleared,
    rate,
    noteSaveStarted,
    noteSaveLanded,
    noteEdited,
  }
}
