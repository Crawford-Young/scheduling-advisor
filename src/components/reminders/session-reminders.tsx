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

/**
 * In-app session reminders (cybond-specs#5, phase A): the session user's due
 * reminders, fetched on every navigation and on window focus (no poll), shown
 * as small cards under the top bar. Dismissing or opening one hides it on this
 * device only (`reminder-dismissals`). A failed fetch shows nothing.
 */
export function SessionReminders(): React.JSX.Element {
  const pathname = usePathname()
  const [reminders, setReminders] = useState<readonly DueReminder[]>([])
  // Bumped on a dismissal so the list re-reads this device's dismissals.
  const [, setDismissals] = useState(0)
  const latestRequest = useRef(0)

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
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [refresh])

  function hide(reminder: DueReminder): void {
    dismissReminder(reminder)
    setDismissals((n) => n + 1)
  }

  const visible = reminders.filter((r) => !isReminderDismissed(r))

  return (
    <section
      aria-label="Session reminders"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 top-[calc(env(safe-area-inset-top)+3.5rem)] z-40 mx-auto flex max-w-md flex-col gap-2 md:left-auto md:w-md"
    >
      {visible.map((reminder) => (
        <Card
          key={`${reminder.id}@${reminder.startAt}`}
          className="pointer-events-auto flex items-center gap-3 py-1 pr-1 pl-3 shadow-lg"
        >
          <BellRing className="text-accent-text size-5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-foreground truncate text-sm font-medium">{reminder.title}</p>
            <p className="text-muted-foreground text-xs">{whenLabel(reminder.startAt)}</p>
          </div>
          <Button asChild size="sm" className="min-h-11 shrink-0">
            {/* The name starts with the visible text (WCAG 2.5.3, label in name). */}
            <Link
              href={`/sessions/${reminder.id}`}
              aria-label={`Open session: ${reminder.title}`}
              onClick={() => hide(reminder)}
            >
              Open session
            </Link>
          </Button>
          <button
            type="button"
            aria-label={`Dismiss reminder: ${reminder.title}`}
            onClick={() => hide(reminder)}
            className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring flex size-11 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </Card>
      ))}
    </section>
  )
}
