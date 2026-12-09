'use client'

import * as React from 'react'
import { Button, Label, Textarea } from '@/lib/ui'
import { MAX_DAY_NOTE_LENGTH, dayNoteSchema, type DayRating } from '@/lib/day-rating'
import { setDayRating } from '@/server/actions/day-ratings'

// The optional private note beside a day's 1-5 rating: the field every surface
// that rates a day shares (the Your days sheet, the yesterday card, the Today
// card, the calendar's evening card). The note lives on the rating's row, so a
// day with no rating shows no field and writes nothing; "Save note" sends the
// text with the day's rating. Unsaved text survives leaving inside the app: when
// the field unmounts (its sheet closes, an in-app navigation changes the page)
// a note that differs from the saved one is saved. A hard reload or a closed
// tab unmounts nothing, so text typed and not saved is lost there.
//
// It has no live region of its own: the host has one status line and one alert,
// and is told when a save starts and how it landed. The host stays mounted
// around a cleared rating and passes `rating` null from the moment the clear
// is chosen (not only once it is saved), so the save made on going away never
// brings a cleared day back.
//
// A host with a save of its own (the Today card's "Save check-in") does not
// keep a second copy of the text: the field owns the draft, tells the host
// whether it is unsaved (`onDirtyChange`), and the host's save sends it through
// the field (`ref.flush`), the same write "Save note" makes. That host shows a
// rating as soon as it is picked, so it passes the pick as `rating` (the field
// shows, and a first note goes out with its rating in the host's one write) and
// what the server holds as `stored`: "Save note" and the save made on going
// away carry only a stored rating, so neither saves a pick nobody pressed Save
// for, and "Save note" is not offered until a rating is stored. It is told of
// every rating write the host makes alone, a clear included (`ref.carry`). The
// save made on going away waits for a write in flight that changes the rating
// and goes out with the rating that write leaves the server holding; a write
// that has landed counts from the moment it lands, whether or not the field
// has rendered since, and a clear that landed is followed by nothing. A clear
// the host carried takes with it the text the field held when it was sent: once
// it lands that text is emptied, and only text changed since stays, unsaved,
// beside a rating picked since. A refused clear changes nothing.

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

/** A write of the day's rating in flight: this field's own, or its host's. */
interface Flight {
  /** The rating it writes; null when it clears the day, and the note with it. */
  readonly rating: DayRating | null
  /** Whether it changes the rating the server holds; "Save note" never does. */
  readonly moves: boolean
  /** The note it carries when the schema takes it; null when it carries none. */
  readonly note: SentNote | null
  /** Whether the server took it. */
  readonly landed: Promise<boolean>
}

/** A rating write that landed and that the host has not yet shown as `stored`. */
interface Settled {
  /** The rating the server holds since; null when the write cleared the day. */
  readonly rating: DayRating | null
}

/** What the field holds at its last render, for the save made as it goes away. */
interface Latest {
  readonly date: string
  readonly rating: DayRating | null
  readonly stored: DayRating | null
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
  const fields = (error as { fieldErrors?: { note?: readonly unknown[] } } | null | undefined)
    ?.fieldErrors
  const noteError = fields?.note?.[0]
  return typeof noteError === 'string' ? noteError : NOTE_FAILED
}

/** What a host with its own save reaches through the field's `ref`. */
export interface DayNoteFieldHandle {
  /**
   * Saves the typed text with `rating` (the rating the host is saving): null
   * when it saved, else the message to show. `onSaving` / `onSaved` stay quiet.
   */
  readonly flush: (rating: DayRating) => Promise<string | null>
  /**
   * The host's own write of `rating` alone (null clears the day) is in flight
   * until `write` settles (null when it saved; a rejection reads as refused),
   * so the save made on going away never puts the older rating back over it.
   * A clear that lands empties the text the field held when this was called.
   */
  readonly carry: (rating: DayRating | null, write: Promise<string | null>) => void
}

export interface DayNoteFieldProps {
  readonly ref?: React.Ref<DayNoteFieldHandle>
  /** The local date, `YYYY-MM-DD`; the server refuses one out of its window. */
  readonly date: string
  /** The day's rating as its host shows it; null hides the field and writes nothing. */
  readonly rating: DayRating | null
  /**
   * The rating the server holds, from a host that shows a pick before saving it;
   * `rating` when left out. "Save note" and the save made on going away carry it.
   */
  readonly stored?: DayRating | null
  /** The day's saved private note, if any. */
  readonly note: string | null
  /** The day the label names: "Note for <subject> (optional)". */
  readonly subject: string
  /** The host is writing this day (its rating): "Save note" waits. */
  readonly busy?: boolean
  /** Counts the times the host cleared the day's rating, which removes the note. */
  readonly cleared?: number
  /** A "Save note" save started. */
  readonly onSaving: () => void
  /** That save landed: null when it saved, else the message to show. */
  readonly onSaved: (failure: string | null) => void
  /** Whether a rated day's typed text differs from its saved note. */
  readonly onDirtyChange?: (dirty: boolean) => void
}

export function DayNoteField({
  ref,
  date,
  rating,
  stored = rating,
  note,
  subject,
  busy = false,
  cleared = 0,
  onSaving,
  onSaved,
  onDirtyChange,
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
  // The host cleared the day: the note went with its rating's row, and the
  // server's echo of that removal is this field's own. The field empties, except
  // beside a rating picked since (one the server does not hold): there the text
  // is settled where the clear lands (`carry`), which empties what the field
  // held when the clear was sent and leaves only text changed since.
  const [seenCleared, setSeenCleared] = React.useState(cleared)
  // The own note as this render leaves it: the cleared count and the server's
  // emptied note can arrive together, and the second block judges the first's.
  let own = ownNote
  if (cleared !== seenCleared) {
    setSeenCleared(cleared)
    if (rating === null || rating === stored) setDraft('')
    own = { note: null }
    setOwnNote(own)
  }
  const waiting = saving || busy
  // Held while a write is in flight; judged when it lands.
  if (!waiting && note !== seenNote) {
    setSeenNote(note)
    if (own?.note !== note) setDraft(note ?? '')
    own = null
    setOwnNote(null)
  }
  // The write in flight, so going away mid-save neither sends its text twice
  // nor writes the rating it is replacing.
  const flying = React.useRef<Flight | null>(null)
  // The last write that changed the rating and landed, kept from the moment it
  // lands until the host's `stored` moves: going away in between must not
  // depend on a render that has not happened yet.
  const settled = React.useRef<Settled | null>(null)
  // The note the server holds, as far as this field knows.
  const saved = own !== null ? own.note : note
  const latest = React.useRef<Latest>({ date, rating, stored, draft, saved: note })
  React.useEffect(() => {
    // The host's `stored` moved: it is the newer word on what the server holds.
    if (stored !== latest.current.stored) settled.current = null
    latest.current = { date, rating, stored, draft, saved }
  })
  // Text the schema refuses counts as unsaved: sending it shows the server's reason.
  const typed = dayNoteSchema.safeParse(draft)
  const dirty = rating !== null && (!typed.success || typed.data !== saved)
  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  // Going away (the sheet closes, the page changes) with unsaved text saves it,
  // with the rating the server holds: never a pick that was not saved.
  React.useEffect(() => {
    const held = latest
    const inFlight = flying
    const lastLanded = settled
    return () => {
      const last = held.current
      const parsed = dayNoteSchema.safeParse(last.draft)
      if (last.rating === null || !parsed.success) return
      const flight = inFlight.current
      const known = flight !== null && flight.note !== null ? flight.note.note : last.saved
      if (parsed.data === known) return
      const leave = (withRating: DayRating | null): void => {
        if (withRating === null) return
        const request = setDayRating({ date: last.date, rating: withRating, note: last.draft })
        // Nothing is left to show a failure in; it must not surface as an unhandled rejection.
        void request.catch(() => null)
      }
      // A rating write that landed since the last render, else the host's
      // `stored`. A clear that landed took the note with it: nothing follows it.
      const serverRating = (): DayRating | null =>
        lastLanded.current !== null ? lastLanded.current.rating : last.stored
      // "Save note" in flight changes no rating, so this write need not wait.
      if (flight === null || !flight.moves) return leave(serverRating())
      // A write in flight is changing the rating: which one the server holds is
      // known once it lands, and this write goes after it.
      void flight.landed.then((landed) => leave(landed ? flight.rating : serverRating()))
    }
  }, [])

  // Set in the press itself: "Save note" stays focusable while a write runs
  // (aria-disabled), so a second press arrives and must find the first one.
  const writing = React.useRef(false)

  /**
   * Holds a write of `carried` as in flight until it settles (null when it
   * saved); resolves to whether the server took it.
   */
  function track(
    carried: DayRating | null,
    sent: SentNote | null,
    write: Promise<string | null>,
  ): Promise<boolean> {
    const before = settled.current !== null ? settled.current.rating : stored
    const moves = carried !== before
    const landed = write.then(
      (failure) => {
        const took = failure === null
        // Recorded first of all, ahead of the host's own handling of the write.
        if (took && moves) settled.current = { rating: carried }
        return took
      },
      // A write that throws was not taken.
      () => false,
    )
    const flight: Flight = { rating: carried, moves, note: sent, landed }
    flying.current = flight
    // A later write may have taken its place by the time this one settles.
    void landed.then(() => {
      if (flying.current === flight) flying.current = null
    })
    return landed
  }

  /** The host's own write of `current` alone; null clears the day. */
  function carry(current: DayRating | null, write: Promise<string | null>): void {
    const landed = track(current, null, write)
    if (current !== null) return
    // A clear takes the note and with it the text the field holds now. Text
    // changed by the time it lands was typed beside a rating picked since.
    const taken = draft
    void landed.then((took) => {
      if (took) setDraft((text) => (text === taken ? '' : text))
    })
  }

  /** The one note write: null when it saved, else the message to show. */
  function send(current: DayRating): Promise<string | null> {
    // The typed text stays in the field whether or not the save lands. Text the
    // schema refuses still goes to the server, whose reason is then shown.
    const sent = typed.success ? { note: typed.data } : null
    writing.current = true
    setSaving(true)
    // A thrown action (network) reads as a failed write, never a crash.
    const write = setDayRating({ date, rating: current, note: draft })
      .catch(() => null)
      .then((result: { data: unknown } | { error: unknown } | null) => {
        writing.current = false
        setSaving(false)
        if (result === null) return NOTE_FAILED
        if ('error' in result) return failureText(result.error)
        setOwnNote(sent)
        return null
      })
    void track(current, sent, write)
    return write
  }

  function save(current: DayRating): void {
    if (busy || writing.current) return
    onSaving()
    void send(current).then(onSaved)
  }

  React.useImperativeHandle(ref, () => ({ flush: send, carry }))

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
      {/* Offered once the server holds a rating to send the note with.
          aria-disabled, not disabled: a natively disabled button drops its focus
          to <body>. `save` is a no-op while a write runs. */}
      {stored !== null && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          aria-busy={waiting}
          aria-disabled={waiting}
          onClick={() => save(stored)}
        >
          Save note
        </Button>
      )}
    </div>
  )
}
