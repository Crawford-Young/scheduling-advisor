'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { CalendarPlus, MessageCircle, Repeat } from 'lucide-react'
import { unstable_rethrow } from 'next/navigation'
import { Button, toast } from '@/lib/ui'
import { EventFormDialog, type EventFormValues } from '@/components/forms/event-form-dialog'
import {
  newHabitDefaults,
  toEventCreateInput,
  toSeriesSubmitInput,
} from '@/components/forms/event-form-submit'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import { connectGoogleCalendar } from '@/server/actions/google-calendar'
import { HABIT_SUGGESTIONS, PLAN_MY_WEEK_PROMPT } from '@/lib/first-run'
import type { Visibility } from '@/lib/schemas/visibility'

const HABIT_ERROR = 'Could not create the habit. Try again.'
const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const OPTION_CLASS =
  'border-border hover:bg-muted focus-visible:ring-ring flex min-h-14 w-full items-start gap-3 rounded-lg border p-3 text-left focus-visible:ring-2 focus-visible:outline-none'

export interface FirstRunStartStepProps {
  /** Stamps the first run done; resolves false when that failed (the caller shows why). */
  readonly finish: (options?: { readonly refresh?: boolean }) => Promise<boolean>
  readonly calendarConnected: boolean
  readonly use24h: boolean
  readonly defaultVisibility: Visibility
  readonly shareDetailsByDefault: boolean
}

/**
 * Step 3 of the first run: one first action (add a habit from a suggestion,
 * connect Google Calendar, or ask Cy to plan the week). Connect and Ask Cy
 * stamp the first run done first and stop if that fails, so it never shows
 * again whatever happens next. A habit is created first and the stamp follows
 * only on success: a failed save keeps the dialog and stamps nothing (once the
 * habit exists, its event alone ends the first run).
 */
export function FirstRunStartStep({
  finish,
  calendarConnected,
  use24h,
  defaultVisibility,
  shareDetailsByDefault,
}: FirstRunStartStepProps): React.JSX.Element {
  const [showSuggestions, setShowSuggestions] = useState(false)
  // null = dialog closed; a fresh seed per open (conditional mount).
  const [seed, setSeed] = useState<Partial<EventFormValues> | null>(null)
  const [isPending, startTransition] = useTransition()

  function handleHabitSubmit(values: EventFormValues): void {
    startTransition(async () => {
      const save = values.recurrence
        ? createSeries(toSeriesSubmitInput(values))
        : createEvent(toEventCreateInput(values))
      const result = await save.catch(() => null)
      if (result === null || 'error' in result) {
        toast.error(HABIT_ERROR)
        return
      }
      setSeed(null)
      await finish()
    })
  }

  function handleConnect(): void {
    startTransition(async () => {
      // No refresh: the first run stays mounted until the redirect to Google.
      if (!(await finish({ refresh: false }))) return
      try {
        await connectGoogleCalendar('/calendar')
      } catch (err) {
        // Success is a redirect to Google, which arrives as a rejection that
        // Next must handle; only a real failure reaches the toast.
        unstable_rethrow(err)
        toast.error(CONNECT_ERROR)
      }
    })
  }

  function handleAskCy(): void {
    startTransition(async () => {
      if (!(await finish())) return
      // Fills Cy's composer only; the person sends it (ChatPopup reads detail.prefill).
      window.dispatchEvent(
        new CustomEvent('open-chat', { detail: { prefill: PLAN_MY_WEEK_PROMPT } }),
      )
    })
  }

  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        className={OPTION_CLASS}
        aria-expanded={showSuggestions}
        aria-controls="first-run-habit-suggestions"
        onClick={() => setShowSuggestions((open) => !open)}
        disabled={isPending}
      >
        <Repeat className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <span className="flex flex-col">
          <span className="text-foreground font-medium">Add a habit</span>
          <span className="text-muted-foreground text-sm">Pick a suggestion or name your own.</span>
        </span>
      </button>
      {showSuggestions && (
        <div
          id="first-run-habit-suggestions"
          role="group"
          aria-label="Habit suggestions"
          className="flex flex-wrap gap-2 pl-1"
        >
          {[...HABIT_SUGGESTIONS, null].map((title) => (
            <Button
              key={title ?? 'other'}
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isPending}
              onClick={() => setSeed({ ...newHabitDefaults(), title: title ?? '' })}
            >
              {title ?? 'Something else'}
            </Button>
          ))}
        </div>
      )}
      {!calendarConnected && (
        <button type="button" className={OPTION_CLASS} onClick={handleConnect} disabled={isPending}>
          <CalendarPlus className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span className="text-foreground font-medium">Connect Google Calendar</span>
            <span className="text-muted-foreground text-sm">
              So Cy can add the events you accept to it.
            </span>
          </span>
        </button>
      )}
      <button type="button" className={OPTION_CLASS} onClick={handleAskCy} disabled={isPending}>
        <MessageCircle className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <span className="flex flex-col">
          <span className="text-foreground font-medium">Ask Cy to plan my week</span>
          <span className="text-muted-foreground text-sm">Opens a chat with Cy.</span>
        </span>
      </button>
      {seed !== null && (
        <EventFormDialog
          open
          mode="create"
          onOpenChange={(open) => {
            if (!open) setSeed(null)
          }}
          onSubmit={handleHabitSubmit}
          isPending={isPending}
          use24h={use24h}
          defaultVisibility={defaultVisibility}
          shareDetailsByDefault={shareDetailsByDefault}
          initialValues={seed}
        />
      )}
    </div>
  )
}
