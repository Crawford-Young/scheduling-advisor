'use client'
import * as React from 'react'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import type { DayLookup } from '@/components/chat/use-day-events'
import type { DayRange } from '@/lib/chat/day-range'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { MIN_WEEK_SESSIONS, firstWeekSlots, weeklyRepeatDays } from '@/lib/chat/first-week'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { ProposalCardShell, type ChatAppendMessage } from '@/components/chat/proposal-card-shell'
import {
  CHECKING_WEEK_TEXT,
  fixedWarning,
  formatWeekdays,
  localDateTime,
  minutesSinceMidnight,
  seriesSlotFields,
  seriesUntil,
  weekWarning,
  type SeriesSlotFields,
} from '@/components/chat/proposal-series'
import { eventCardSummary } from '@/lib/chat/card-signal'
import { isStaleBuildError } from '@/lib/action-error-notice'
import { isSignedOutActionError } from '@/lib/login-callback'

// Re-exported so existing importers (tool-result-renderer, day-proposal-preview)
// keep pulling the recurrence and append types from the card.
export type { ChatAppendMessage, RecurrenceFrequency }

// The count segment's unit noun per frequency — matches the proposeEvent
// recurrence semantics: weekly's recurrenceCount is a WEEK count (weeks ×
// selected weekdays), while daily/monthly's is a plain occurrence count in that
// frequency's own unit.
const COUNT_UNIT: Record<RecurrenceFrequency, string> = {
  weekly: 'week',
  daily: 'day',
  monthly: 'month',
}

/** The count segment of the summary: `8 weeks` / `4 days` / `6 months` / `1 week`. */
function formatCount(recurrence: RecurrenceFrequency, count: number): string {
  return `${count} ${COUNT_UNIT[recurrence]}${count === 1 ? '' : 's'}`
}

/** `Repeats weekly · Mon–Fri · 8 weeks` — frequency, weekly-only weekday list, optional count. */
function buildRecurrenceSummary(
  recurrence: RecurrenceFrequency,
  recurrenceDays: readonly DayOfWeek[] | undefined,
  recurrenceCount: number | undefined,
): string {
  const segments = [`Repeats ${recurrence}`]
  if (recurrence === 'weekly' && recurrenceDays && recurrenceDays.length > 0) {
    segments.push(formatWeekdays(recurrenceDays))
  }
  if (recurrenceCount !== undefined) {
    segments.push(formatCount(recurrence, recurrenceCount))
  }
  return segments.join(' · ')
}

// ─── createSeries mapping (recurring confirm) ──────────────────────────────
// Mirrors calendar-client.tsx's `toSeriesSubmitInput` conventions: local
// calendar/wall-clock math only (never toISOString/UTC-string parsing for date
// components), and a per-freq payload that OMITS every field the freq doesn't
// use (createSeriesSchema's superRefine rejects stray extras from another
// freq's rule shape).

// Noon on the typed date: no zone has a DST gap there (#628).
const CLEAR_OF_ANY_GAP = '12:00'

interface SeriesRuleFields {
  readonly weekdays?: readonly number[]
  readonly dayOfMonth?: number
}

/** Per-freq rule fields only — daily sends neither, matching createSeriesSchema. */
function buildSeriesRuleFields(
  recurrence: RecurrenceFrequency,
  recurrenceDays: readonly DayOfWeek[] | undefined,
  date: string,
): SeriesRuleFields {
  // The typed calendar date, never the built instant: a time in a gap that ends
  // the day builds on the next day (#628).
  if (recurrence === 'weekly') {
    const days = weeklyRepeatDays(recurrenceDays, date)
    return { weekdays: days.map((day) => WEEKDAY_ORDER.indexOf(day)) }
  }
  if (recurrence === 'monthly') {
    return { dayOfMonth: localDateTime(date, CLEAR_OF_ANY_GAP).getDate() }
  }
  return {}
}

/**
 * What a proposal built from one of the person's templates adds (cybond-specs#45):
 * the template's blocks under fresh ids and its colour. Sent as-is on approval and
 * validated by the action like any other payload; left out when absent.
 */
interface TemplateFields {
  readonly details?: readonly DetailBlock[]
  readonly color?: string | null
}

function templateFields(
  details: TemplateFields['details'],
  color: TemplateFields['color'],
): TemplateFields {
  return {
    ...(details !== undefined && { details }),
    ...(color !== undefined && { color }),
  }
}

interface RecurringProposalInput extends TemplateFields {
  readonly title: string
  readonly date: string
  readonly start: string
  readonly description?: string
  readonly recurrence: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
  readonly recurrenceCount?: number
}

// createSeries' input shape as this card emits it (analog of calendar-client's
// SeriesSubmitInput) — typed so a field-name typo fails tsc, not just the
// runtime zod parse.
interface SeriesSubmitInput extends SeriesRuleFields, SeriesSlotFields, TemplateFields {
  readonly title: string
  readonly description?: string
  readonly freq: RecurrenceFrequency
  readonly until: Date | null
}

/** Maps a recurring proposal onto `createSeries`' input shape (see module doc above). */
function buildSeriesInput(input: RecurringProposalInput, durationMin: number): SeriesSubmitInput {
  return {
    title: input.title,
    ...(input.description !== undefined && { description: input.description }),
    ...templateFields(input.details, input.color),
    freq: input.recurrence,
    ...buildSeriesRuleFields(input.recurrence, input.recurrenceDays, input.date),
    ...seriesSlotFields(input.date, input.start, durationMin),
    until: seriesUntil(input.date, input.recurrence, input.recurrenceCount),
  }
}

/**
 * Whether a throw proves that the create never ran, so no event can exist: the
 * proxy refused the call because the session has ended (both actions return
 * their own `Unauthorized`, they never throw it), or the server did not find
 * the action, which Next says only from its lookup before running one.
 */
function neverRan(error: unknown): boolean {
  return isSignedOutActionError(error) || isStaleBuildError(error)
}

export interface EventProposalCardProps {
  readonly title: string
  readonly date: string
  readonly start: string
  readonly end: string
  readonly description?: string
  readonly recurrence?: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
  readonly recurrenceCount?: number
  /** A template's blocks (fresh ids), sent with the event on approval. */
  readonly details?: readonly DetailBlock[]
  /** A template's colour; null when it has none. */
  readonly color?: string | null
  /** The template the proposal was built from, shown as a plain text line. */
  readonly templateName?: string
  /**
   * `created` is the new calendar row for a one-off proposal. A recurring confirm
   * passes nothing: createSeries returns a SERIES id, never an event row.
   */
  readonly onConfirmed: (created?: {
    id: string
    title: string
    start: string
    end: string
  }) => void
  readonly onDenied: (reason: string) => void
  /** Called as Confirm or Retry is sent; what it returns runs only if no event was made for sure. */
  readonly onSending?: () => (() => void) | undefined
  readonly append?: (message: ChatAppendMessage) => void
  /** The day column or the week strip (popup and phone only). */
  readonly preview?: React.ReactNode
  /**
   * The local range `dayLookup` was fetched with: the day of the proposal's one
   * session, or its first week when that holds two or more.
   */
  readonly dayRange: DayRange
  /** The events in that range, looked up ONCE by the parent (`useDayEvents`, cybond-specs#9). */
  readonly dayLookup: DayLookup
}

const CHECKING_DAY_TEXT = 'Checking your day…'

export function EventProposalCard({
  title,
  date,
  start,
  end,
  description,
  recurrence,
  recurrenceDays,
  recurrenceCount,
  details,
  color,
  templateName,
  onConfirmed,
  onDenied,
  onSending,
  append,
  preview,
  dayRange,
  dayLookup,
}: EventProposalCardProps): React.JSX.Element {
  // Every line this card sends names the proposal (cybond-specs#52).
  const summary = eventCardSummary({ title, date, start, end, recurring: Boolean(recurrence) })

  // cybond-specs#9: warn before approval when the proposal overlaps a fixed
  // event. Every session of a repeating proposal's first week is checked; later
  // weeks are not. While the lookup is pending there is no ✓ (so nothing can be
  // added unchecked); a failed lookup shows ✓ and no warning, so approval is
  // never blocked.
  const slots = firstWeekSlots({ date, start, end, recurrence, recurrenceDays, recurrenceCount })
  const showsWeek = slots.length >= MIN_WEEK_SESSIONS

  function overlapWarning(): string | null {
    if (showsWeek) return weekWarning(slots, dayLookup)
    if (dayLookup.status !== 'ready') return null
    return fixedWarning(overlapsFixed(slots[0]!, dayLookup.events, dayRange))
  }

  async function send(): Promise<
    Awaited<ReturnType<typeof createSeries>> | Awaited<ReturnType<typeof createEvent>>
  > {
    // No recurrence → the plain single-event path (createEvent), byte-unchanged.
    // A recurrence proposal now creates a REAL event series (createSeries) —
    // the sliding-window generation sweep materialises its occurrences server-
    // side; there is no more client-side occurrence fan-out. Neither payload
    // carries `visibility`: both actions fall back to the account default
    // (calendarPrefs.defaultVisibility) when it is omitted.
    if (recurrence) {
      return createSeries(
        buildSeriesInput(
          {
            title,
            date,
            start,
            recurrence,
            ...(description !== undefined && { description }),
            ...templateFields(details, color),
            ...(recurrenceDays !== undefined && { recurrenceDays }),
            ...(recurrenceCount !== undefined && { recurrenceCount }),
          },
          // The typed wall-clock length: the built instants misread a gap (#628).
          minutesSinceMidnight(end) - minutesSinceMidnight(start),
        ),
      )
    }
    return createEvent({
      title,
      startAt: localDateTime(date, start).toISOString(),
      endAt: localDateTime(date, end).toISOString(),
      ...(description !== undefined && { description }),
      ...templateFields(details, color),
    })
  }

  async function write(): ReturnType<typeof send> {
    const putBack = onSending?.()
    try {
      const result = await send()
      if ('error' in result) putBack?.()
      return result
    } catch (error) {
      // Any other throw is a lost answer: the event may exist, so it stays out.
      if (neverRan(error)) putBack?.()
      throw error
    }
  }

  function handleConfirmed({ id }: { readonly id: string }): void {
    onConfirmed(
      recurrence
        ? undefined
        : {
            id,
            title,
            start: localDateTime(date, start).toISOString(),
            end: localDateTime(date, end).toISOString(),
          },
    )
  }

  const timeLabel = `${date} · ${start}–${end}`
  const recurrenceSummary = recurrence
    ? buildRecurrenceSummary(recurrence, recurrenceDays, recurrenceCount)
    : null
  return (
    <ProposalCardShell
      title={title}
      summary={summary}
      heading={
        <>
          <p className="text-card-foreground truncate text-sm font-medium">{title}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">{timeLabel}</p>
          {recurrenceSummary && (
            <p className="text-muted-foreground mt-0.5 text-xs">{recurrenceSummary}</p>
          )}
          {description && <p className="text-muted-foreground mt-1 text-xs">{description}</p>}
          {templateName && (
            <p className="text-muted-foreground mt-1 text-xs">{`From template: ${templateName}`}</p>
          )}
        </>
      }
      checking={dayLookup.status === 'loading'}
      checkingText={showsWeek ? CHECKING_WEEK_TEXT : CHECKING_DAY_TEXT}
      overlapWarning={overlapWarning()}
      failureText="Couldn't create the event. Try again."
      write={write}
      onConfirmed={handleConfirmed}
      onDenied={onDenied}
      append={append}
    >
      {preview}
    </ProposalCardShell>
  )
}
