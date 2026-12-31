'use client'
import * as React from 'react'
import { useState, useTransition } from 'react'
import { CalendarCheck, CalendarPlus, MessageCircle, Repeat } from 'lucide-react'
import { unstable_rethrow } from 'next/navigation'
import { toast } from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { EventFormDialog, type EventFormValues } from '@/components/forms/event-form-dialog'
import {
  newHabitDefaults,
  nextFullHourRange,
  toEventCreateInput,
  toSeriesSubmitInput,
} from '@/components/forms/event-form-submit'
import {
  createEventOnce,
  type CreateForm,
  noticeNotCreated,
  openCreateForm,
  sendTry,
} from '@/components/forms/create-once'
import { createSeries } from '@/server/actions/series'
import { connectGoogleCalendar } from '@/server/actions/google-calendar'
import { HABIT_SUGGESTIONS, PLAN_MY_WEEK_PROMPT } from '@/lib/first-run'
import type { Visibility } from '@/lib/schemas/visibility'
import type { DayWindow } from '@/lib/calendar-windows'
import { formatSignupDeal, type SignupDeal } from '@/lib/signup-deal'
import {
  noticeActionError,
  noticeUnconfirmed,
  NOTICED,
  UNCONFIRMED,
} from '@/lib/action-error-notice'

const SAVE_ERROR = {
  habit: 'Could not create the habit. Try again.',
  event: 'Could not create the event. Try again.',
} as const
const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const OPTION_CLASS =
  'border-border hover:bg-surface-raised focus-visible:ring-ring flex min-h-14 w-full items-start gap-3 rounded-lg border p-3 text-left focus-visible:ring-2 focus-visible:outline-none'

export interface FirstRunStartStepProps {
  /** Stamps the first run done; resolves false when that failed (the caller shows why). */
  readonly finish: (options?: { readonly refresh?: boolean }) => Promise<boolean>
  readonly calendarConnected: boolean
  readonly use24h: boolean
  readonly defaultVisibility: Visibility
  readonly shareDetailsByDefault: boolean
  /** Wake and sleep hours, Sunday first: a first habit is offered inside them. */
  readonly dayWindows?: readonly DayWindow[]
  /** Cy needs tokens: without any, adding a first event takes Ask Cy's place. */
  readonly hasTokens: boolean
  /** The signup deal this account was given (cybond-specs#21), named above the options; null when none. */
  readonly signupDeal: SignupDeal | null
}

/** The open create dialog: what it makes (for the error) and its seed. */
interface CreateSeed {
  readonly kind: keyof typeof SAVE_ERROR
  readonly values: Partial<EventFormValues>
  /** One per open dialog, so saving again sends the same ids. */
  readonly form: CreateForm
}

/**
 * Step 3 of the first run: one first action (add a habit from a suggestion,
 * connect Google Calendar, and either ask Cy to plan the week or, with no
 * tokens for Cy, add a first event). Connect and Ask Cy stamp the first run
 * done first and stop if that fails, so it never shows again whatever happens
 * next. A habit or event is created first and the stamp follows only on
 * success: a failed save keeps the dialog and stamps nothing (once it exists,
 * its event alone ends the first run).
 */
export function FirstRunStartStep({
  finish,
  calendarConnected,
  use24h,
  defaultVisibility,
  shareDetailsByDefault,
  dayWindows,
  hasTokens,
  signupDeal,
}: FirstRunStartStepProps): React.JSX.Element {
  const [showSuggestions, setShowSuggestions] = useState(false)
  // null = dialog closed; a fresh seed per open (conditional mount).
  const [seed, setSeed] = useState<CreateSeed | null>(null)
  const [isPending, startTransition] = useTransition()

  function openDialog(kind: CreateSeed['kind'], values: CreateSeed['values']): void {
    setSeed({ kind, values, form: openCreateForm(undefined, shareDetailsByDefault) })
  }

  function handleCreateSubmit({ kind, form }: CreateSeed, values: EventFormValues): void {
    startTransition(async () => {
      const save = (): Promise<object> =>
        values.recurrence
          ? createSeries(toSeriesSubmitInput({ ...values, seriesId: form.seriesId }))
          : createEventOnce(form, toEventCreateInput(values))
      const sent = values.recurrence ? 'series' : 'event'
      const result = await sendTry(form, sent, save).catch(noticeUnconfirmed)
      // No refresh: the dialog stays up, and saving again sends the same ids.
      if (result === NOTICED || result === UNCONFIRMED) return
      if ('error' in result) {
        noticeNotCreated(result, form, SAVE_ERROR[kind], use24h)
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
        if (!noticeActionError(err)) toast.error(CONNECT_ERROR)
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

  // Held, not disabled: a pressed option keeps its focus while the save runs.
  function held(
    onClick: () => void,
  ): Pick<React.ComponentProps<'button'>, 'aria-disabled' | 'onClick'> {
    return isPending ? { 'aria-disabled': true } : { onClick }
  }

  return (
    <div className="flex flex-col gap-3">
      {signupDeal !== null && (
        <p className="text-accent-text text-sm font-medium">{formatSignupDeal(signupDeal)}</p>
      )}
      <button
        type="button"
        className={OPTION_CLASS}
        aria-expanded={showSuggestions}
        aria-controls="first-run-habit-suggestions"
        {...held(() => setShowSuggestions((open) => !open))}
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
            <HeldButton
              key={title ?? 'other'}
              type="button"
              variant="outline"
              className="min-h-11"
              busy={isPending}
              onClick={() =>
                openDialog('habit', { ...newHabitDefaults(dayWindows), title: title ?? '' })
              }
            >
              {title ?? 'Something else'}
            </HeldButton>
          ))}
        </div>
      )}
      {!calendarConnected && (
        <button type="button" className={OPTION_CLASS} {...held(handleConnect)}>
          <CalendarPlus className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span className="text-foreground font-medium">Connect Google Calendar</span>
            <span className="text-muted-foreground text-sm">
              So you can add times Cy suggests to it.
            </span>
          </span>
        </button>
      )}
      {hasTokens ? (
        <button type="button" className={OPTION_CLASS} {...held(handleAskCy)}>
          <MessageCircle className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span className="text-foreground font-medium">Ask Cy to plan my week</span>
            <span className="text-muted-foreground text-sm">Opens a chat with Cy.</span>
          </span>
        </button>
      ) : (
        <button
          type="button"
          className={OPTION_CLASS}
          {...held(() => openDialog('event', { ...nextFullHourRange(), allDay: false }))}
        >
          <CalendarCheck className="text-accent-text mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <span className="flex flex-col">
            <span className="text-foreground font-medium">Add your first event</span>
            <span className="text-muted-foreground text-sm">Put something on your calendar.</span>
          </span>
        </button>
      )}
      {seed !== null && (
        <EventFormDialog
          open
          mode="create"
          onOpenChange={(open) => {
            if (!open) setSeed(null)
          }}
          onSubmit={(values) => handleCreateSubmit(seed, values)}
          isPending={isPending}
          use24h={use24h}
          defaultVisibility={defaultVisibility}
          shareDetailsByDefault={shareDetailsByDefault}
          initialValues={seed.values}
        />
      )}
    </div>
  )
}
