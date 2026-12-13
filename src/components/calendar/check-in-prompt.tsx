'use client'

import * as React from 'react'
import Link from 'next/link'
import { X } from 'lucide-react'
import { Button } from '@/lib/ui'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { DayNoteField, NOTE_SAVED } from '@/components/day-ratings/day-note-field'
import { RatingChoice } from '@/components/day-ratings/rating-choice'
import {
  CHECK_IN_PROMPT_DISMISSED_PREFIX,
  checkInPromptDismissedKey,
  localDateKey,
  shouldPromptCheckIn,
  type CheckInPromptEvent,
} from '@/lib/check-in-prompt'
import type { DayRating } from '@/lib/day-rating'
import { setDayRating } from '@/server/actions/day-ratings'

// The calendar's evening "Check in on today" card: the day check-in has its own
// page (/check-in), which no phone tab reaches, so the main screen points at it
// once the day is done. It also takes the day's 1-5 rating (cybond-specs#34), saved
// on tap, and once the day is rated its optional private note (DayNoteField):
// the two share the card's one status line and alert, and never write at once.
// Dismissing the card with unsaved note text saves it. Visibility depends on the browser's clock and storage, so nothing
// renders on the server or during hydration.

const MINUTE_MS = 60_000
const RATING_LABEL = 'How was today?'
const RATING_FAILED = 'Failed to save rating'
const RATING_SAVED = 'Rating saved.'

/** A tapped rating, and the server's rating it replaced (a new server value wins). */
interface RatingPick {
  readonly value: DayRating
  readonly from: DayRating | null
}

interface ShownError {
  readonly id: number
  readonly text: string
}
const DISMISSED_VALUE = '1'
// What Tab could land on, for handing focus on once the card is gone.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Whether Tab could reach `el`. `checkVisibility` arrived in Safari 17.4; the
 * layout-box test is the fallback for older Safari. */
interface MaybeCheckVisibility {
  readonly checkVisibility?: () => boolean
}

function isRendered(el: HTMLElement): boolean {
  const supported = (el as MaybeCheckVisibility).checkVisibility !== undefined
  return supported ? el.checkVisibility() : el.getClientRects().length > 0
}

// The clock is minute-grained: the snapshot holds still within a minute, and
// the card appears at most a minute after its time.
function subscribeMinute(onTick: () => void): () => void {
  const id = window.setInterval(onTick, MINUTE_MS)
  return () => window.clearInterval(id)
}

function currentMinute(): number {
  return Math.floor(Date.now() / MINUTE_MS)
}

function serverMinute(): null {
  return null
}

/** Whether `date` was dismissed in an earlier page load; blocked storage reads as no. */
function storedDismissal(date: string): boolean {
  try {
    return window.localStorage.getItem(checkInPromptDismissedKey(date)) !== null
  } catch {
    return false
  }
}

/** Stores today's dismissal and drops older days'; a refused write is ignored. */
function storeDismissal(date: string): void {
  const key = checkInPromptDismissedKey(date)
  try {
    const stale: string[] = []
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const name = window.localStorage.key(i)
      if (name?.startsWith(CHECK_IN_PROMPT_DISMISSED_PREFIX) && name !== key) stale.push(name)
    }
    stale.forEach((name) => window.localStorage.removeItem(name))
    window.localStorage.setItem(key, DISMISSED_VALUE)
  } catch {
    // Blocked or full storage: the in-memory dismissal holds for this page.
  }
}

export interface CheckInPromptProps {
  /** The viewer's zone, the one the day check-in itself uses (the `tz` cookie). */
  readonly timeZone: string
  /** Today's events, as the server read them. */
  readonly events: readonly CheckInPromptEvent[]
  /** Today's day check-in is already saved. */
  readonly checkedIn: boolean
  /** The viewer's local date (`YYYY-MM-DD`) the server read the day for. */
  readonly date: string
  /** That day's saved rating, if any. */
  readonly rating: DayRating | null
  /** That day's saved private note, if any; shown only to its owner. */
  readonly note: string | null
}

export function CheckInPrompt({
  timeZone,
  events,
  checkedIn,
  date,
  rating,
  note,
}: CheckInPromptProps): React.JSX.Element | null {
  const headingId = React.useId()
  const sectionRef = React.useRef<HTMLElement>(null)
  const minute = React.useSyncExternalStore<number | null>(
    subscribeMinute,
    currentMinute,
    serverMinute,
  )
  const [dismissedHere, setDismissedHere] = React.useState<string | null>(null)
  const [pick, setPick] = React.useState<RatingPick | null>(null)
  const [saving, setSaving] = React.useState(false)
  // One write at a time, so two quick taps never land out of order; the ref
  // closes the gap before `saving` re-renders.
  const savingRef = React.useRef(false)
  // The note field's own save: it and a rating tap wait for each other.
  const [noteSaving, setNoteSaving] = React.useState(false)
  const noteSavingRef = React.useRef(false)
  const [status, setStatus] = React.useState<string | null>(null)
  const [error, setError] = React.useState<ShownError | null>(null)
  const shownRating = pick !== null && pick.from === rating ? pick.value : rating

  function showError(text: string): void {
    setError((prev) => ({ id: (prev?.id ?? 0) + 1, text }))
  }

  function rate(value: DayRating): void {
    if (savingRef.current || noteSavingRef.current) return
    savingRef.current = true
    const previous = pick
    setPick({ value, from: rating })
    setSaving(true)
    setStatus(null)
    // A thrown action (network) reads as a failed save, never a crash.
    void setDayRating({ date, rating: value })
      .catch(() => null)
      .then((result) => {
        savingRef.current = false
        setSaving(false)
        if (result !== null && !('error' in result)) {
          setStatus(RATING_SAVED)
          setError(null)
          return
        }
        setPick(previous)
        showError(typeof result?.error === 'string' ? result.error : RATING_FAILED)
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

  if (minute === null) return null
  const now = new Date(minute * MINUTE_MS)
  const today = localDateKey(now, timeZone)
  const dismissed = dismissedHere === today || storedDismissal(today)
  if (!shouldPromptCheckIn(now, timeZone, events, checkedIn, dismissed ? today : null)) return null

  function dismiss(): void {
    // The focused X is about to unmount; hand focus on to the calendar after
    // the card (the next Tab stop) rather than let it drop to <body>. Only a
    // rendered control: below xl the first one is the hidden mini-month's.
    const after = sectionRef.current?.nextElementSibling?.querySelectorAll<HTMLElement>(FOCUSABLE)
    const next = Array.from(after ?? []).find(isRendered)
    storeDismissal(today)
    setDismissedHere(today)
    next?.focus()
  }

  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      className="border-border bg-card flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border py-2 pr-1 pl-4"
    >
      <div className="min-w-0 flex-1">
        <h2 id={headingId} className="text-sm font-semibold">
          Check in on today
        </h2>
        <p className="text-muted-foreground text-sm">How did your day go?</p>
      </div>
      <Button asChild size="sm" className="min-h-11 shrink-0">
        <Link href="/check-in?from=calendar">
          Check in
          <LinkPendingReporter />
        </Link>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        aria-label="Dismiss the check-in reminder for today"
        onClick={dismiss}
      >
        <X aria-hidden="true" className="size-4" />
      </Button>
      {/* Its own full-width row, so the card wraps rather than overflows at 375px. */}
      <div data-slot="check-in-rating" className="basis-full space-y-1 pr-3 pb-1">
        {/* Visible prompt; the group carries the same text as its accessible name. */}
        <p aria-hidden="true" className="text-sm font-medium">
          {RATING_LABEL}
        </p>
        <RatingChoice
          label={RATING_LABEL}
          value={shownRating}
          onChange={rate}
          busy={saving || noteSaving}
        />
        <DayNoteField
          key={date}
          date={date}
          rating={shownRating}
          note={note}
          subject="today"
          busy={saving}
          onSaving={noteSaveStarted}
          onSaved={noteSaveLanded}
        />
        <p aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
          {status}
        </p>
        {/* Always mounted so it is a live region before text arrives; keyed so the
            same message twice is a new node, announced again. */}
        <p role="alert" className="text-destructive-text text-sm empty:hidden">
          {error !== null && <span key={error.id}>{error.text}</span>}
        </p>
      </div>
    </section>
  )
}
