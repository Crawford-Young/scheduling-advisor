'use client'
import * as React from 'react'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import { useProposalWhen } from '@/components/chat/clock-setting'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { DayLookup } from '@/components/chat/use-day-events'
import type { DayRange } from '@/lib/chat/day-range'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'
import type { DayOfWeek, RecurrenceFrequency } from '@/lib/chat/weekdays'
import { ProposalCardShell, type ChatAppendMessage } from '@/components/chat/proposal-card-shell'
import { browserZone, fixedWarning } from '@/components/chat/proposal-series'
import { eventCardSummary } from '@/lib/chat/card-signal'
import { skippedProposalTime } from '@/lib/chat/proposal-date'
import {
  eventSeriesInput,
  oneOffEventInput,
  proposalInstant,
  recurrenceWords,
} from '@/lib/chat/proposal-series'
import type { CardOutcome } from '@/lib/chat/pending-proposals'

// Re-exported so existing importers (tool-result-renderer, day-proposal-preview)
// keep pulling the recurrence and append types from the card.
export type { ChatAppendMessage, RecurrenceFrequency }

export interface EventProposalCardProps {
  /**
   * The id the event or series is made under, the same on every press: a create
   * whose answer was lost then meets its own row instead of adding a second one.
   */
  readonly createId: string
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
  readonly outcome?: CardOutcome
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
  readonly append?: (message: ChatAppendMessage) => void
  readonly preview?: React.ReactNode // Task 8 slots DayProposalPreview here (popup only)
  /** The proposal day's local range — the one `dayLookup` was fetched with. */
  readonly dayRange: DayRange
  /** That day's events, looked up ONCE by the parent (`useDayEvents`, cybond-specs#9). */
  readonly dayLookup: DayLookup
}

const NO_OVERLAPS: readonly DayEvent[] = []
const CHECKING_DAY_TEXT = 'Checking your day…'

export function EventProposalCard({
  createId,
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
  outcome,
  onConfirmed,
  onDenied,
  append,
  preview,
  dayRange,
  dayLookup,
}: EventProposalCardProps): React.JSX.Element {
  // Every line this card sends names the proposal (cybond-specs#52).
  const when = useProposalWhen()
  const summary = eventCardSummary({ title, date, start, end, recurring: Boolean(recurrence) })

  // cybond-specs#9: warn before approval when the proposal overlaps a fixed
  // event. v1 checks the ANCHOR day only, also for a recurring proposal (its
  // later occurrences are not checked). While the lookup is pending there is
  // no ✓ (so nothing can be added unchecked); a failed lookup shows ✓ and no
  // warning, so approval is never blocked.
  const fixedOverlaps = React.useMemo(
    () =>
      dayLookup.status === 'ready'
        ? overlapsFixed({ date, start, end }, dayLookup.events, dayRange)
        : NO_OVERLAPS,
    [dayLookup, dayRange, date, start, end],
  )

  async function write(): Promise<
    Awaited<ReturnType<typeof createSeries>> | Awaited<ReturnType<typeof createEvent>>
  > {
    // No recurrence → the plain single-event path (createEvent).
    // A recurrence proposal now creates a REAL event series (createSeries) —
    // the sliding-window generation sweep materialises its occurrences server-
    // side; there is no more client-side occurrence fan-out. Neither payload
    // carries `visibility`: both actions fall back to the account default
    // (calendarPrefs.defaultVisibility) when it is omitted.
    const proposal = { title, date, start, end, description, details, color }
    if (recurrence) {
      const recurring = { ...proposal, recurrence, recurrenceDays, recurrenceCount }
      return createSeries({ id: createId, ...eventSeriesInput(recurring, browserZone()) })
    }
    return createEvent({ id: createId, ...oneOffEventInput(proposal, browserZone()) })
  }

  // A one-off time the spring change skips in this browser's zone: a create would land at the wrong time.
  function skippedTimeRefusal(): string | null {
    const skipped = skippedProposalTime(browserZone(), { date, start, end, recurrence })
    return skipped === null
      ? null
      : `${when.time(skipped)} doesn't exist on ${when.day(date)} because the clocks change that night. Deny this and ask Cy for another time.`
  }

  function handleConfirmed({ id }: { readonly id: string }): void {
    onConfirmed(
      recurrence
        ? undefined
        : {
            id,
            title,
            start: proposalInstant(date, start, browserZone()).toISOString(),
            end: proposalInstant(date, end, browserZone()).toISOString(),
          },
    )
  }

  const timeLabel = `${when.day(date)} · ${when.times(start, end)}`
  const recurrenceSummary = recurrence
    ? recurrenceWords(recurrence, recurrenceDays, recurrenceCount)
    : null
  return (
    <ProposalCardShell
      title={title}
      summary={summary}
      heading={
        <>
          <p className="text-card-foreground truncate text-sm font-medium max-[20rem]:wrap-anywhere max-[20rem]:whitespace-normal">
            {title}
          </p>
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
      checkingText={CHECKING_DAY_TEXT}
      overlapWarning={fixedWarning(fixedOverlaps)}
      failureText="Couldn't create the event. Try again."
      outcome={outcome}
      cardKey={createId}
      refusal={skippedTimeRefusal}
      write={write}
      onConfirmed={handleConfirmed}
      onDenied={onDenied}
      append={append}
    >
      {preview}
    </ProposalCardShell>
  )
}
