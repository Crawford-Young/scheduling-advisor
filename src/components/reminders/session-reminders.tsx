'use client'

import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { BellRing, X } from 'lucide-react'
import { Button, Card } from '@/lib/ui'
import { dismissReminder, isReminderDismissed } from '@/lib/reminder-dismissals'
import type { DueReminder } from '@/lib/session-reminders'
import { fetchDueReminders } from '@/server/actions/reminders'

const TIME_FORMAT: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }

/** "Starts at 10:00" or "Started at 10:00", in the viewer's own zone and locale. */
function whenLabel(startAt: string): string {
  const start = new Date(startAt)
  const time = start.toLocaleTimeString([], TIME_FORMAT)
  return start.getTime() > Date.now() ? `Starts at ${time}` : `Started at ${time}`
}

/** Focus `main` (made focusable without joining the tab order) so focus never drops to body. */
function focusMain(): void {
  const main = document.querySelector('main')
  if (main === null) return
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1
  main.focus()
}

/**
 * In-app session reminders (cybond-specs#5, phase A): the session user's due
 * reminders, fetched on every navigation, on window focus and when the page
 * becomes visible again (no poll). ONE card shows at a time, the earliest due,
 * with "+N more" when others wait, so the stack never covers the page's own
 * controls. Dismissing or opening it hides it on this device only
 * (`reminder-dismissals`) and moves focus to the next card's dismiss button,
 * or to `main` when none is left. A failed fetch shows nothing.
 */
export function SessionReminders(): React.JSX.Element {
  const pathname = usePathname()
  const [reminders, setReminders] = useState<readonly DueReminder[]>([])
  // Bumped on a dismissal so the list re-reads this device's dismissals.
  const [dismissals, setDismissals] = useState(0)
  const latestRequest = useRef(0)
  const dismissRef = useRef<HTMLButtonElement>(null)
  const moveFocus = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++latestRequest.current
    let next: readonly DueReminder[]
    try {
      next = await fetchDueReminders()
    } catch {
      next = []
    }
    if (request === latestRequest.current) setReminders(next)
  }, [])

  useEffect(() => {
    void refresh()
  }, [pathname, refresh])

  useEffect(() => {
    function handleFocus(): void {
      void refresh()
    }
    // An installed app coming back to the front may fire no window focus.
    function handleVisibility(): void {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [refresh])

  useEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    if (dismissRef.current === null) focusMain()
    else dismissRef.current.focus()
  }, [dismissals])

  function hide(reminder: DueReminder): void {
    dismissReminder(reminder)
    moveFocus.current = true
    setDismissals((n) => n + 1)
  }

  const visible = reminders.filter((r) => !isReminderDismissed(r))
  const current = visible[0]
  const more = visible.length - 1

  // The live region is always mounted; the labelled section exists only with
  // a card in it, so there is never an empty landmark.
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 top-[calc(env(safe-area-inset-top)+3.5rem)] z-40 mx-auto max-w-md md:left-auto md:w-md"
    >
      {current !== undefined && (
        <section aria-label="Session reminders">
          <Card className="pointer-events-auto flex items-center gap-3 py-1 pr-1 pl-3 shadow-lg">
            <BellRing className="text-accent-text size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-foreground truncate text-sm font-medium">{current.title}</p>
              <p className="text-muted-foreground text-xs">
                {whenLabel(current.startAt)}
                {more > 0 && <span> · +{more} more</span>}
              </p>
            </div>
            <Button asChild size="sm" className="min-h-11 shrink-0">
              {/* The name starts with the visible text (WCAG 2.5.3, label in name). */}
              <Link
                href={`/sessions/${current.id}`}
                aria-label={`Open session: ${current.title}`}
                onClick={() => hide(current)}
              >
                Open session
              </Link>
            </Button>
            <button
              ref={dismissRef}
              type="button"
              aria-label={`Dismiss reminder: ${current.title}`}
              onClick={() => hide(current)}
              className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring flex size-11 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </Card>
        </section>
      )}
    </div>
  )
}
