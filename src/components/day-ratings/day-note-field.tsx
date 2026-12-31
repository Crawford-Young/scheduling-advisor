'use client'

import * as React from 'react'
import { Button, Label, Textarea, toast } from '@/lib/ui'
import {
  MAX_DAY_NOTE_LENGTH,
  NOTE_SAVE_FAILED,
  dayNoteSchema,
  holdsDayNote,
  type DayRating,
} from '@/lib/day-rating'
import { longDayName } from '@/lib/day-rating-views'
import { setDayRating } from '@/server/actions/day-ratings'
import { mayBeStored } from '@/lib/may-be-stored'
import { noticeElse, noticeThen, NOTICED } from '@/lib/action-error-notice'

// The optional private note beside a day's 1-5 rating: the field every surface
// that rates a day shares (the Your days sheet, the yesterday card, the Today
// card, the calendar's evening card). The note lives on the rating's row, so a
// day with no rating shows no field and writes nothing; "Save note" sends the
// text with the day's rating, and writes nothing when the text is the saved
// note. Unsaved text survives leaving inside the app: when the field unmounts
// (its sheet closes, an in-app navigation changes the page) a note that differs
// from the saved one is saved, and a toast says so if that save fails. A reload,
// a closed tab or a phone putting the browser away unmounts nothing: the page
// going out of sight (`pagehide`, `visibilitychange`) saves the text the way
// "Save note" does, unless a write of the day is in flight or a note write of
// the day waits on one, and the browser may end the page before that save lands.
//
// The only live region of its own is the characters-left line, spoken once
// typing pauses. Otherwise the host has one status line and one alert, is told
// when a save starts and how it landed, and of every edit (`onEdited`), so a
// "Note saved." no longer speaks for changed text. The host stays mounted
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
// every rating write the host makes alone, a clear included (`ref.carry`).
//
// "Save note" and the save made on going away wait for every write in flight in
// this tab that changes the day's rating (this field's, its host's, or another
// surface's, told through `trackDayWrite`), those sent while they wait included,
// and go out with the rating the newest one that took leaves the server holding;
// when none took, with the rating held before them. Such note writes of a day,
// from any field and the host's `ref.flush` included, queue in the order made,
// and one made while others queue waits too; once the rating writes land they
// go out in that order. A flush carries the rating its host asked for, so one
// that changes the rating makes the writes queued after it wait for it in turn
// and go out with the rating it leaves. None is dropped for a newer one, so the
// newest text, sent last, lands last. A write that has landed counts from the
// moment it lands, whether or not the field has rendered since. A clear that
// landed is followed by nothing: "Save note" says the day was cleared, and the
// field keeps that until the host's `stored` moves. A clear the host carried
// takes with it the text the field held when it was sent: once it lands that
// text is emptied, and only text changed since stays, unsaved, beside a rating
// picked since. A refused clear changes nothing. A "Save note" whose field has
// gone by the time its write fails says so in a toast, as the save made on
// going away does, unless a later write of the same field holds newer text
// (that write's own landing, or its toast, speaks for the field).

/** A stored note the schema would read as blank counts as no note. */
function blankAsNull(stored: string | null): string | null {
  const parsed = dayNoteSchema.safeParse(stored)
  return parsed.success && parsed.data === null ? null : stored
}

/** The line a host announces once a note save landed. */
export const NOTE_SAVED = 'Note saved.'
/** What "Save note" answers, through the host's alert, when the text is the saved note. */
export const NOTE_UNCHANGED = 'Nothing new to save.'
/** What "Save note" answers when a clear of the day landed: the note went with the rating. */
export const NOTE_DAY_CLEARED = 'The day’s rating was cleared, so the note was not saved.'

const NOTE_HINT = 'Only you can see it. Clearing the rating removes the note.'
/** Beside typed text whose stored note was changed on another page or device. */
const NOTE_MOVED = 'This note was changed somewhere else. Saving puts yours in its place.'
const NOTE_ROWS = 3
/** The characters-left line appears once this few (or fewer) remain. */
export const NOTE_COUNT_SHOWN_FROM = 100
/** How long typing pauses before a screen reader hears the characters left. */
export const NOTE_COUNT_PAUSE_MS = 1000

/** A note this field sent: in flight, or saved and not yet echoed by the server. */
interface SentNote {
  readonly note: string | null
}

/** The note typed text started from, once the day was found to hold another one. */
interface MovedFrom extends SentNote {
  /** The other note, when a save's answer named it: a page read may be older than that answer. */
  readonly answered?: SentNote
}

/** Whether the day still holds a note the typed text did not start from, as far as can be told. */
function stillMoved(from: MovedFrom, saved: string | null, caughtUp: boolean): boolean {
  if (from.answered !== undefined) return !caughtUp || from.answered.note !== saved
  return !caughtUp && from.note !== saved
}

/** What a save made on its own names beside its text: the note it started from, and the text it follows. */
interface StartedFrom {
  readonly noteFrom: string | null
  readonly noteSent?: string | null
}

function startedFrom(noteFrom: string | null, before: SentNote | null): StartedFrom {
  return before === null ? { noteFrom } : { noteFrom, noteSent: before.note }
}

/** Whether the day now holds `text`: an answer that names no note took it as sent. */
function tookText(data: { readonly note?: string | null }, text: string | null): boolean {
  return data.note === undefined || holdsDayNote(data.note, text)
}

/** A write of the day's rating in flight: this field's own, or its host's. */
interface Flight {
  /** The note it carries when the schema takes it; null when it carries none. */
  readonly note: SentNote | null
}

/** A write in flight that changes a day's rating, from any surface. */
interface DayWrite {
  /** The rating it writes; null when it clears the day, and the note with it. */
  readonly rating: DayRating | null
  /** The rating the server held when it was sent, as far as its sender knew. */
  readonly before: DayRating | null
  /** Whether the server took it; never rejects. */
  readonly landed: Promise<boolean>
}

/** A write that has landed, and whether the server took it. */
interface LandedDayWrite {
  readonly write: DayWrite
  readonly took: boolean
}

/** A note write waiting for a day's rating writes; told how they landed. */
type QueuedNoteWrite = (landed: readonly LandedDayWrite[]) => void

// Every write in flight in this tab that changes a day's rating, per day, in the
// order sent: server actions go out one at a time, so that is also the order
// they land in. And the note writes waiting on them, per day, in the order made.
const dayWrites = new Map<string, Set<DayWrite>>()
const queuedNoteWrites = new Map<string, QueuedNoteWrite[]>()

/**
 * Holds a write of `date`'s rating, `before` to `rating` (null clears the day),
 * as in flight until `landed` settles, so a note saved as its field goes away
 * goes out after it and with the rating it leaves. A write that keeps the
 * rating is not held.
 */
export function trackDayWrite(
  date: string,
  rating: DayRating | null,
  before: DayRating | null,
  landed: Promise<boolean>,
): void {
  if (rating === before) return
  const writes = dayWrites.get(date) ?? new Set<DayWrite>()
  dayWrites.set(date, writes)
  const write: DayWrite = { rating, before, landed }
  writes.add(write)
  void landed.then(() => writes.delete(write))
}

function dayWritesInFlight(date: string): boolean {
  return (dayWrites.get(date)?.size ?? 0) > 0
}

/**
 * Whether a note write of `date` must wait: its rating writes are in flight,
 * or note writes made earlier wait on them.
 */
function noteWriteMustWait(date: string): boolean {
  return dayWritesInFlight(date) || queuedNoteWrites.has(date)
}

/**
 * Sends `write` once every rating write of `date` in flight has landed, after
 * the note writes queued before it, in the order made, so the newest text
 * lands last.
 */
function queueNoteWrite(date: string, write: QueuedNoteWrite): void {
  const queue = queuedNoteWrites.get(date)
  if (queue !== undefined) {
    queue.push(write)
    return
  }
  const fresh = [write]
  queuedNoteWrites.set(date, fresh)
  void sendQueued(date, fresh)
}

/**
 * Sends `queue` in order as the rating writes of `date` land. A queued write
 * that changes the rating (a host's flush) is waited for in turn, so the ones
 * after it go out once it lands, told of every write landed so far. One that
 * throws (a host's `onSaved`) neither stops the ones after it nor leaves the
 * day's queue open; the first such error is thrown once the queue is done.
 */
async function sendQueued(date: string, queue: QueuedNoteWrite[]): Promise<void> {
  const landed: LandedDayWrite[] = []
  const thrown: unknown[] = []
  try {
    while (queue.length > 0) {
      landed.push(...(await landDayWrites(date)))
      while (queue.length > 0 && !dayWritesInFlight(date)) {
        try {
          queue.shift()!(landed)
        } catch (error) {
          thrown.push(error)
        }
      }
    }
  } finally {
    queuedNoteWrites.delete(date)
  }
  if (thrown.length > 0) throw thrown[0]
}

/** Waits for every write of `date`'s rating in flight and any sent meanwhile, in the order sent. */
async function landDayWrites(date: string): Promise<readonly LandedDayWrite[]> {
  const landed: LandedDayWrite[] = []
  // A landed write has left the set by the time its round is read.
  for (let pending = [...dayWrites.get(date)!]; pending.length > 0;) {
    const took = await Promise.all(pending.map((write) => write.landed))
    landed.push(...pending.map((write, at) => ({ write, took: took[at]! })))
    pending = [...dayWrites.get(date)!]
  }
  return landed
}

/**
 * The rating the server holds once `landed` are in: the newest that took, else
 * the last write the field saw land (`settled`), else what the first replaced.
 */
function ratingAfter(landed: readonly LandedDayWrite[], settled: Settled | null): DayRating | null {
  const took = landed.findLast((write) => write.took)
  if (took !== undefined) return took.write.rating
  return settled !== null ? settled.rating : landed[0]!.write.before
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
  /** The stored note the typed text started from: an older one than `saved` once that moved. */
  readonly from: string | null
  /** Whether the stored note was changed somewhere else under the typed text. */
  readonly moved: boolean
  readonly unsureRef: React.RefObject<boolean> | undefined
}

/** The toast for a save made on going away that did not land. */
function leaveFailedText(date: string): string {
  return `Your note for ${longDayName(date)} was not saved.`
}

/** The room left once the save has trimmed the text, near the cap. */
function charactersLeft(draft: string): string | null {
  const left = MAX_DAY_NOTE_LENGTH - draft.trim().length
  if (left > NOTE_COUNT_SHOWN_FROM) return null
  return `${left} ${left === 1 ? 'character' : 'characters'} left`
}

/** The server's reason when it gave one (a message, or the note's field error). */
function failureText(error: unknown): string {
  if (typeof error === 'string') return error
  const fields = (error as { fieldErrors?: { note?: readonly unknown[] } } | null | undefined)
    ?.fieldErrors
  const noteError = fields?.note?.[0]
  return typeof noteError === 'string' ? noteError : NOTE_SAVE_FAILED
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
  /** Nothing says whether a save of the host's landed: nothing is sent, on going away either. */
  readonly unsure?: boolean
  /** The same as `unsure`, true from the moment it is known: read once the field has gone. */
  readonly unsureRef?: React.RefObject<boolean>
  /** Nothing says whether this field's save landed. */
  readonly onUnsure?: () => void
  /** Counts the times the host cleared the day's rating, which removes the note. */
  readonly cleared?: number
  /** A "Save note" save started. */
  readonly onSaving: () => void
  /** That save landed: null when it saved, else the message to show. */
  readonly onSaved: (failure: string | null) => void
  /** Whether a rated day's typed text differs from its saved note. */
  readonly onDirtyChange?: (dirty: boolean) => void
  /** The text was edited: a "Note saved." line no longer speaks for it. */
  readonly onEdited?: () => void
}

export function DayNoteField({
  ref,
  date,
  rating,
  stored = rating,
  note,
  subject,
  busy: hostBusy = false,
  unsure = false,
  unsureRef,
  onUnsure,
  cleared = 0,
  onSaving,
  onSaved,
  onDirtyChange,
  onEdited,
}: DayNoteFieldProps): React.JSX.Element | null {
  const noteId = React.useId()
  const noteHintId = React.useId()
  const noteCountId = React.useId()
  const [saving, setSaving] = React.useState(false)
  // The text in the field. The server's note replaces it only when that note
  // itself changes and the text is still the last one stored: typed text that
  // is not stored stays, whatever a refresh brings.
  const [draft, setDraft] = React.useState(note ?? '')
  const [seenNote, setSeenNote] = React.useState(note)
  // This field's own saved note, until the server's note moves: its echo must
  // not replace what has been typed since.
  const [ownNote, setOwnNote] = React.useState<SentNote | null>(null)
  // The stored note was changed somewhere else under text typed here: the note
  // that text started from, else null. Only a press may put this text over the
  // newer one, never the save made on going away.
  const [movedFrom, setMovedFrom] = React.useState<MovedFrom | null>(null)
  // The host cleared the day: the note went with its rating's row, and the
  // server's echo of that removal is this field's own. The field empties, except
  // beside a rating picked since (one the server does not hold): there the text
  // is settled where the clear lands (`carry`), which empties what the field
  // held when the clear was sent and leaves only text changed since.
  const [seenCleared, setSeenCleared] = React.useState(cleared)
  // The own note as this render leaves it: the cleared count and the server's
  // emptied note can arrive together, and the second block judges the first's.
  let own = ownNote
  let text = draft
  if (cleared !== seenCleared) {
    setSeenCleared(cleared)
    if (rating === null || rating === stored) {
      text = ''
      setDraft(text)
    }
    own = { note: null }
    setOwnNote(own)
    // The note changed somewhere else went with the day.
    setMovedFrom(null)
  }
  const busy = hostBusy || unsure
  const waiting = saving || busy
  // Held while a write is in flight; judged when it lands.
  if (!waiting && note !== seenNote) {
    const held = dayNoteSchema.safeParse(text)
    const known = blankAsNull(own !== null ? own.note : seenNote)
    const untouched = held.success && held.data === known
    setSeenNote(note)
    if (own?.note !== note) {
      if (untouched) setDraft(note ?? '')
      setMovedFrom(untouched ? null : (movedFrom ?? { note: known }))
    }
    own = null
    setOwnNote(null)
  }
  // The write in flight, so going away mid-save neither sends its text twice
  // nor writes the rating it is replacing.
  const flying = React.useRef<Flight | null>(null)
  // How many note writes this field has sent: a failed one with a newer one
  // after it is spoken for by the newer one.
  const noteWritesSent = React.useRef(0)
  // The text of the last note write sent, until the server's note moves: its
  // answer may be lost, so a save made on its own names it as the text it follows.
  const lastSent = React.useRef<SentNote | null>(null)
  React.useEffect(() => {
    lastSent.current = null
  }, [seenNote])
  // The rating the server holds as far as this field knows ahead of its host:
  // the last write that changed the rating and landed, from the moment it lands,
  // or what a wait in the note-write queue found the writes it waited for left.
  // Kept until the host's `stored` moves: going away in between must not depend
  // on a render that has not happened yet.
  const settled = React.useRef<Settled | null>(null)
  // The note the server holds, as far as this field knows, read through the
  // schema's blank rule: a stored note of only zero-width characters is no note.
  const saved = blankAsNull(own !== null ? own.note : note)
  // A save made on its own names it. Never a note that arrived under the text:
  // the server would find that one unchanged and put the text in its place.
  const from = movedFrom !== null ? movedFrom.note : blankAsNull(own !== null ? own.note : seenNote)
  const latest = React.useRef<Latest>({
    date,
    rating,
    stored,
    draft,
    saved: blankAsNull(note),
    from: blankAsNull(note),
    moved: false,
    unsureRef,
  })
  React.useEffect(() => {
    // The host's `stored` moved: it is the newer word on what the server holds.
    if (stored !== latest.current.stored) settled.current = null
    const moved = movedFrom !== null
    latest.current = { date, rating, stored, draft, saved, from, moved, unsureRef }
  })
  // Text the schema refuses counts as unsaved: sending it shows the server's reason.
  const typed = dayNoteSchema.safeParse(draft)
  const caughtUp = typed.success && typed.data === saved
  const dirty = rating !== null && !caughtUp
  // The text is the note stored now, or that note is again the one the text
  // started from: nothing else is under the text any more. After an answer that
  // named another note, only that note as the text says so.
  if (movedFrom !== null && !waiting && !stillMoved(movedFrom, saved, caughtUp)) setMovedFrom(null)
  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  // Going away (the sheet closes, the page changes) with unsaved text saves it,
  // with the rating the server holds: never a pick that was not saved.
  React.useEffect(() => {
    const held = latest
    const inFlight = flying
    const lastLanded = settled
    const sentCount = noteWritesSent
    const sentText = lastSent
    return () => {
      const last = held.current
      const parsed = dayNoteSchema.safeParse(last.draft)
      if (last.unsureRef?.current || last.rating === null || !parsed.success) return
      const flight = inFlight.current
      const known = flight !== null && flight.note !== null ? flight.note.note : last.saved
      if (parsed.data === known) return
      // Text on its way was saved by a press; this newer text follows it.
      if (last.moved && flight === null) {
        toast.error(leaveFailedText(last.date))
        return
      }
      const before = flight?.note ?? sentText.current
      const leave = (withRating: DayRating | null): void => {
        if (withRating === null) return
        sentCount.current += 1
        // Nothing is left on screen to show a failure in, so a toast says it; a
        // thrown request must not surface as an unhandled rejection either.
        // Applied only while the day still holds that rating (#268), and beside
        // another note the day holds.
        void setDayRating({
          date: last.date,
          rating: withRating,
          note: last.draft,
          expectedRating: withRating,
          ...startedFrom(last.from, before),
        })
          .catch(noticeElse(null))
          .then((result) => {
            if (result === NOTICED) return
            if (result === null || 'error' in result || !tookText(result.data, parsed.data)) {
              toast.error(leaveFailedText(last.date))
            }
          })
      }
      // A rating write of this field's that landed, or what a wait of its own
      // found, since the last render (`settled`), else the host's `stored`. A
      // clear that landed took the note with it: nothing follows it.
      if (!noteWriteMustWait(last.date)) {
        return leave(lastLanded.current !== null ? lastLanded.current.rating : last.stored)
      }
      // Writes in flight, from any surface, are changing the day's rating: which
      // one the server holds is known once they land, and this write goes after
      // them (sent earlier, it would land first and they would take its rating
      // back; sent with a rating they replace, it would put that rating back),
      // and after the note writes already waiting, whose text is older.
      // One of them may have ended with no clear answer: then nothing follows it.
      queueNoteWrite(last.date, (landed) => {
        if (last.unsureRef?.current) toast.error(leaveFailedText(last.date))
        else leave(ratingAfter(landed, lastLanded.current))
      })
    }
  }, [])
  // Whether the field has gone: a "Save note" that fails after that has no
  // field left to show it beside, so a toast says it.
  const gone = React.useRef(false)
  React.useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
    }
  }, [])

  // The characters left as a screen reader hears them: set once typing pauses,
  // so the count is not read out on every key.
  const [announced, setAnnounced] = React.useState<string | null>(null)
  const pause = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => clearTimeout(pause.current), [])

  function edit(text: string): void {
    setDraft(text)
    onEdited?.()
    clearTimeout(pause.current)
    pause.current = setTimeout(() => setAnnounced(charactersLeft(text)), NOTE_COUNT_PAUSE_MS)
  }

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
      // A write that throws was not taken; an older build's says so itself.
      noticeThen(false),
    )
    trackDayWrite(date, carried, before, landed)
    const flight: Flight = { note: sent }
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

  /**
   * The one note write: null when it saved, else the message to show. With
   * `expected` the server applies it only while the day still holds that rating
   * (#268), so text saved from a tab that has not caught up never puts back a
   * rating changed elsewhere nor brings back a day cleared elsewhere. A save
   * made on its own (`alone`) names the note it started from too, so another
   * note the day holds is kept with it.
   */
  function send(current: DayRating, expected?: DayRating, alone = false): Promise<string | null> {
    // The typed text stays in the field whether or not the save lands. Text the
    // schema refuses still goes to the server, whose reason is then shown.
    const sent = typed.success ? { note: typed.data } : null
    noteWritesSent.current += 1
    writing.current = true
    setSaving(true)
    // A thrown action (network) reads as a failed write, never a crash.
    const input = { date, rating: current, note: draft }
    const started = alone ? startedFrom(from, lastSent.current) : {}
    if (sent !== null) lastSent.current = sent
    const write = setDayRating(
      expected === undefined ? input : { ...input, expectedRating: expected, ...started },
    )
      .catch((error: unknown) => {
        if (mayBeStored(error)) onUnsure?.()
        return noticeThen(null)(error)
      })
      .then((result) => {
        writing.current = false
        setSaving(false)
        if (result === null) return NOTE_SAVE_FAILED
        if ('error' in result) {
          if (result.error === NOTE_SAVE_FAILED) onUnsure?.()
          return failureText(result.error)
        }
        const kept = result.data.note
        if (sent === null || kept === undefined || kept === sent.note) {
          setOwnNote(sent)
          setMovedFrom(null)
          return null
        }
        // The day holds another note: with this text after it, or alone where
        // both had no room. The field shows the two together only while nothing
        // was typed since; else the text stays, for a press to put in its place.
        const both = holdsDayNote(kept, sent.note)
        const shown = both && latest.current.draft === draft && kept !== null
        setOwnNote({ note: kept })
        if (shown) setDraft(kept)
        setMovedFrom(shown ? null : { note: from, answered: { note: kept } })
        return both ? null : leaveFailedText(date)
      })
    void track(current, sent, write)
    return write
  }

  /** The rating the server holds, a landed write the host has not shown as `stored` included. */
  function heldRating(): DayRating | null {
    return settled.current !== null ? settled.current.rating : stored
  }

  /**
   * "Save note"'s write of `current`, its landing told to the host. Once the
   * field has gone a failure is also said in a toast, unless a later write of
   * the field (the save made on going away) holds newer text and speaks for it.
   */
  function sendAnswered(current: DayRating, alone = false): void {
    const write = send(current, current, alone)
    const mine = noteWritesSent.current
    void write.then((failure) => {
      if (failure !== null && gone.current && noteWritesSent.current === mine) {
        toast.error(leaveFailedText(date))
      }
      onSaved(failure)
    })
  }

  /**
   * The host's save of the text with `rating` (`ref.flush`). While note writes
   * of the day must wait it is one of them, in the order made, so a waiting
   * save's older text never lands after it.
   */
  function flush(rating: DayRating): Promise<string | null> {
    if (!noteWriteMustWait(date)) return sendFlush(rating)
    // Judged at the press: a rating of this field's still on its way counts as
    // changed, as the one picked over it may be the one it replaces.
    const picked = rating !== heldRating() || flying.current !== null
    writing.current = true
    // Its text counts as on its way, so going away meanwhile does not send it twice.
    flying.current = { note: typed.success ? { note: typed.data } : null }
    return new Promise((resolve) => {
      queueNoteWrite(date, (landed) => {
        writing.current = false
        flying.current = null
        // The write it waited for may be stored or not: nothing follows it.
        if (unsureRef?.current) return resolve(NOTE_SAVE_FAILED)
        // The rating the server holds now, which this save replaces: a change
        // makes the note writes queued after it wait for it.
        const held = ratingAfter(landed, settled.current)
        settled.current = { rating: held }
        // A rating nobody changed here never takes the place of a newer one.
        const next = picked ? rating : held
        if (next === null) return resolve(NOTE_DAY_CLEARED)
        void sendFlush(next).then(resolve)
      })
    })
  }

  /**
   * A flush keeping the rating this tab holds is a note save, applied only
   * while the day still holds it; one changing it is the person's own pick,
   * written as picked.
   */
  function sendFlush(rating: DayRating): Promise<string | null> {
    return send(rating, rating === heldRating() ? rating : undefined)
  }

  /** "Save note", or the same save made on its own: the text with the rating the server holds. */
  function save(alone = false): void {
    if (busy || writing.current) return
    // The saved text again (outer spaces aside) is no write: the press is still answered.
    if (!dirty) return onSaved(NOTE_UNCHANGED)
    if (!noteWriteMustWait(date)) {
      const current = heldRating()
      // A clear landed and took the note with it: writing now would bring the day back.
      if (current === null) return onSaved(NOTE_DAY_CLEARED)
      onSaving()
      return sendAnswered(current, alone)
    }
    // A write of the day's rating is in flight, maybe from a surface that has
    // gone (a sheet reopened before its tap landed): sent now, this note would
    // land after it with the rating it replaces. So it waits, as the save made
    // on going away does, in the order made.
    onSaving()
    writing.current = true
    setSaving(true)
    // Its text counts as on its way, so going away meanwhile does not send it twice.
    flying.current = { note: typed.success ? { note: typed.data } : null }
    queueNoteWrite(date, (landed) => {
      writing.current = false
      flying.current = null
      // The write it waited for may be stored or not: nothing follows it.
      if (unsureRef?.current) {
        setSaving(false)
        return onSaved(NOTE_SAVE_FAILED)
      }
      const current = ratingAfter(landed, settled.current)
      // What the server holds now, cleared included, until the host's `stored` moves:
      // a later press or the save made on going away sends with it, or not at all.
      settled.current = { rating: current }
      if (current !== null) return sendAnswered(current)
      setSaving(false)
      onSaved(NOTE_DAY_CLEARED)
    })
  }

  // A reload, a closed tab or a phone putting the browser away unmounts nothing,
  // so the page going out of sight saves unsaved text as "Save note" does. It
  // waits for nothing: with a write in flight, or a note write waiting on one,
  // it is skipped (the save made on going away still follows that write inside
  // the app), and after a clear landed it writes and says nothing. The browser
  // may end the page before a save sent here lands.
  const saveOnHide = React.useEffectEvent((): void => {
    if (!dirty || movedFrom !== null || !typed.success) return
    if (noteWriteMustWait(date) || heldRating() === null) return
    save(true)
  })
  React.useEffect(() => {
    const onPageHide = (): void => saveOnHide()
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') saveOnHide()
    }
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  React.useImperativeHandle(ref, () => ({ flush, carry }))

  if (rating === null) return null
  const left = charactersLeft(draft)
  return (
    <div className="space-y-1 pt-2">
      <Label htmlFor={noteId} className="text-sm">
        Note for {subject} (optional)
      </Label>
      <Textarea
        id={noteId}
        aria-describedby={left === null ? noteHintId : `${noteHintId} ${noteCountId}`}
        maxLength={MAX_DAY_NOTE_LENGTH}
        rows={NOTE_ROWS}
        value={draft}
        onChange={(event) => edit(event.target.value)}
      />
      <p id={noteHintId} className="text-muted-foreground text-sm">
        {NOTE_HINT}
      </p>
      {/* Always mounted, so it is a live region before the note moves. */}
      <p role="status" data-note-moved="" className="text-sm empty:hidden">
        {movedFrom !== null && dirty ? NOTE_MOVED : null}
      </p>
      {/* Read with the field when it is reached; spoken while typing by the line below. */}
      <p id={noteCountId} data-note-count="" className="text-muted-foreground text-sm empty:hidden">
        {left}
      </p>
      {/* Always mounted, so it is a live region before the count first changes. */}
      <p data-note-count-announcer="" aria-live="polite" className="sr-only">
        {announced}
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
          onClick={() => save()}
        >
          Save note
        </Button>
      )}
    </div>
  )
}
