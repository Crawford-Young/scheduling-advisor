'use client'

import * as React from 'react'
import Link from 'next/link'
import { X } from 'lucide-react'
import { Button } from '@/lib/ui'
import { LinkPendingReporter } from '@/components/layout/nav-progress'
import {
  CHECK_IN_PROMPT_DISMISSED_PREFIX,
  checkInPromptDismissedKey,
  localDateKey,
  shouldPromptCheckIn,
  type CheckInPromptEvent,
} from '@/lib/check-in-prompt'

// The calendar's evening "Check in on today" card: the day check-in lives on
// /reflections, which no nav tab reaches, so the main screen points at it once
// the day is done. Visibility depends on the browser's clock and storage, so
// nothing renders on the server or during hydration.

const MINUTE_MS = 60_000
const DISMISSED_VALUE = '1'
// What Tab could land on, for handing focus on once the card is gone.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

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
}

export function CheckInPrompt({
  timeZone,
  events,
  checkedIn,
}: CheckInPromptProps): React.JSX.Element | null {
  const headingId = React.useId()
  const sectionRef = React.useRef<HTMLElement>(null)
  const minute = React.useSyncExternalStore<number | null>(
    subscribeMinute,
    currentMinute,
    serverMinute,
  )
  const [dismissedHere, setDismissedHere] = React.useState<string | null>(null)

  if (minute === null) return null
  const now = new Date(minute * MINUTE_MS)
  const today = localDateKey(now, timeZone)
  const dismissed = dismissedHere === today || storedDismissal(today)
  if (!shouldPromptCheckIn(now, timeZone, events, checkedIn, dismissed ? today : null)) return null

  function dismiss(): void {
    // The focused X is about to unmount; hand focus on to the calendar after
    // the card (the next Tab stop) rather than let it drop to <body>.
    const next = sectionRef.current?.nextElementSibling?.querySelector<HTMLElement>(FOCUSABLE)
    storeDismissal(today)
    setDismissedHere(today)
    next?.focus()
  }

  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      className="border-border bg-card flex items-center gap-3 rounded-lg border py-2 pr-1 pl-4"
    >
      <div className="min-w-0 flex-1">
        <h2 id={headingId} className="text-sm font-semibold">
          Check in on today
        </h2>
        <p className="text-muted-foreground text-sm">How did your day go?</p>
      </div>
      <Button asChild size="sm" className="min-h-11 shrink-0">
        <Link href="/reflections#day-check-in">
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
    </section>
  )
}
