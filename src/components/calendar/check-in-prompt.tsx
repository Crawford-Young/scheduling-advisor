'use client'

import * as React from 'react'
import Link from 'next/link'
import { X } from 'lucide-react'
import { Button } from '@/lib/ui'
import { IconTooltip } from '@/components/ui-shims/icon-tooltip'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import { RatingPickFields } from '@/components/day-ratings/rating-pick-fields'
import { useRatingPick } from '@/components/day-ratings/use-rating-pick'
import {
  CHECK_IN_PROMPT_DISMISSED_PREFIX,
  checkInPromptDismissedKey,
  localDateKey,
  shouldPromptCheckIn,
  type CheckInPromptEvent,
} from '@/lib/check-in-prompt'
import type { DayRating } from '@/lib/day-rating'

// The calendar's evening "Check in on today" card: the day check-in has its own
// page (/check-in), which no phone tab reaches, so the main screen points at it
// once the day is done. It also takes the day's 1-5 rating (cybond-specs#34), saved
// on tap by `useRatingPick`, the one implementation it shares with
// DayRatingEditor, and once the day is rated its optional private note
// (DayNoteField): the two share the card's one status line and alert, and never
// write at once.
// Dismissing the card with unsaved note text saves it. Visibility depends on the browser's clock and storage, so nothing
// renders on the server or during hydration.

const MINUTE_MS = 60_000
const RATING_LABEL = 'How was today?'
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

/** The first control Tab reaches in the elements after `el`, however many hold none. */
function firstControlAfter(el: Element | null): HTMLElement | undefined {
  for (let next = el?.nextElementSibling; next; next = next.nextElementSibling) {
    const control = Array.from(next.querySelectorAll<HTMLElement>(FOCUSABLE)).find(isRendered)
    if (control !== undefined) return control
  }
  return undefined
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
function storedDismissal(userId: string, date: string): boolean {
  try {
    return window.localStorage.getItem(checkInPromptDismissedKey(userId, date)) !== null
  } catch {
    return false
  }
}

/** Stores today's dismissal and drops other days'; a refused write is ignored. */
function storeDismissal(userId: string, date: string): void {
  const key = checkInPromptDismissedKey(userId, date)
  try {
    const stale: string[] = []
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const name = window.localStorage.key(i)
      // Another account's dismissal of today stays: only other days are stale.
      if (name?.startsWith(CHECK_IN_PROMPT_DISMISSED_PREFIX) && !name.endsWith(`:${date}`)) {
        stale.push(name)
      }
    }
    stale.forEach((name) => window.localStorage.removeItem(name))
    window.localStorage.setItem(key, DISMISSED_VALUE)
  } catch {
    // Blocked or full storage: the in-memory dismissal holds for this page.
  }
}

export interface CheckInPromptProps {
  /** The signed-in user's id (not their email): the dismissal is theirs alone. */
  readonly userId: string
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
  userId,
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
  // Called before the early returns below: hooks run on every render.
  const pick = useRatingPick(date, rating)

  if (minute === null) return null
  const now = new Date(minute * MINUTE_MS)
  const today = localDateKey(now, timeZone)
  const dismissed = dismissedHere === today || storedDismissal(userId, today)
  if (!shouldPromptCheckIn(now, timeZone, events, checkedIn, dismissed ? today : null)) return null

  function dismiss(): void {
    // The focused X is about to unmount; hand focus on to the calendar after
    // the card (the next Tab stop) rather than let it drop to <body>. Only a
    // rendered control: focus on an unrendered one is a no-op.
    const next = firstControlAfter(sectionRef.current)
    storeDismissal(userId, today)
    setDismissedHere(today)
    next?.focus()
  }

  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      className="border-border bg-card flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border py-2 pr-1 pl-4"
    >
      <div className="min-w-0 flex-1 max-[20rem]:basis-full">
        <h2 id={headingId} className="text-sm font-semibold">
          Check in on today
        </h2>
        <p className="text-muted-foreground text-sm">How did your day go?</p>
      </div>
      {/* Outlined, so it never competes with the header's filled Add below. The
          floating session reminder keeps its own filled button. */}
      <Button asChild variant="outline" size="sm" className="min-h-11 shrink-0">
        <Link href="/check-in?from=calendar">
          Check in
          <LinkPendingReporter />
        </Link>
      </Button>
      <IconTooltip label="Dismiss">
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
      </IconTooltip>
      {/* Its own full-width row, so the card wraps rather than overflows at 375px. */}
      <RatingPickFields
        pick={pick}
        date={date}
        note={note}
        label={RATING_LABEL}
        subject="today"
        className="basis-full space-y-1 pr-3 pb-1"
      />
    </section>
  )
}
