'use client'
import * as React from 'react'
import { useTrackedSave } from '@/components/chat/card-saves'
import { Check, TriangleAlert, X } from 'lucide-react'
import { Badge, Button, Card, CardContent, Input } from '@/lib/ui'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import type { DayEvent } from '@/components/chat/day-proposal-preview'
import type { DayLookup } from '@/components/chat/use-day-events'
import type { DayRange } from '@/lib/chat/day-range'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { computeUntilFromCount } from '@/lib/chat/proposal-until'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'
import { skippedProposalTime } from '@/lib/chat/proposal-date'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { cn } from '@/lib/utils'
import { localEndOfDay } from '@/lib/local-end-of-day'
import { noticeActionError } from '@/lib/action-error-notice'
import { wallClockSlotStart } from '@/components/forms/event-form-submit'
import {
  ACCEPTED_BADGE_CLASS,
  CONFIRM_BUTTON_CLASS,
  DECLINED_BADGE_CLASS,
  DENY_BUTTON_CLASS,
} from '@/components/chat/decision-styles'
import { confirmedLine, denyLine, eventCardSummary } from '@/lib/chat/card-signal'

// Re-exported so existing importers (tool-result-renderer, day-proposal-preview)
// keep pulling the recurrence type from the card.
export type { RecurrenceFrequency }

/**
 * Shape of a message appended to the chat transcript from an approval card.
 * With the ai@7 client stack there is no `append` helper on `useChat`; the
 * surface wraps `sendMessage`, and every card-driven line is a user turn
 * ([CONFIRMED]/[DENY]/[CONFIRM]).
 */
export interface ChatAppendMessage {
  readonly role: 'user'
  readonly content: string
  /** What the person typed on a declined card, as `content` also quotes it. */
  readonly reason?: string
}

// Smallest run of consecutive weekdays rendered as a "First–Last" range rather
// than a middot-joined list.
const MIN_RANGE_LENGTH = 3

/** Human weekday summary: contiguous runs collapse to `Mon–Fri`, else `Mon · Fri`. */
function formatWeekdays(days: readonly DayOfWeek[]): string {
  const sorted = [...days].sort((a, b) => WEEKDAY_ORDER.indexOf(a) - WEEKDAY_ORDER.indexOf(b))
  const indices = sorted.map((d) => WEEKDAY_ORDER.indexOf(d))
  const contiguous =
    sorted.length >= MIN_RANGE_LENGTH &&
    indices.every((n, i) => i === 0 || n === indices[i - 1]! + 1)
  if (contiguous) return `${sorted[0]}–${sorted[sorted.length - 1]}`
  return sorted.join(' · ')
}

// The count segment's unit noun per frequency — matches the proposeEvent
// recurrence semantics: weekly's recurrenceCount is a WEEK count (weeks ×
// selected weekdays), while daily/monthly's is a plain occurrence count in that
// frequency's own unit.
const COUNT_UNIT: Record<RecurrenceFrequency, string> = {
  weekly: 'weeks',
  daily: 'days',
  monthly: 'months',
}

/** The count segment of the summary: `8 weeks` / `4 days` / `6 months`. */
function formatCount(recurrence: RecurrenceFrequency, count: number): string {
  return `${count} ${COUNT_UNIT[recurrence]}`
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

const MINUTES_PER_HOUR = 60
// Noon on the typed date: no zone has a DST gap there (#628).
const CLEAR_OF_ANY_GAP = '12:00'

/** Local Date from a 'YYYY-MM-DD' date + 'HH:MM' time (wall-clock, host TZ). */
function localDateTime(date: string, time: string): Date {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, min] = time.split(':').map(Number)
  return new Date(y!, mo! - 1, d!, h!, min!)
}

/** Minutes since local midnight from an 'HH:MM' time string. */
function minutesSinceMidnight(time: string): number {
  const [h, min] = time.split(':').map(Number)
  return h! * MINUTES_PER_HOUR + min!
}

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
  const typedDay = localDateTime(date, CLEAR_OF_ANY_GAP)
  if (recurrence === 'weekly') {
    const tokens =
      recurrenceDays && recurrenceDays.length > 0
        ? recurrenceDays
        : [WEEKDAY_ORDER[typedDay.getDay()]!]
    return { weekdays: tokens.map((token) => WEEKDAY_ORDER.indexOf(token)) }
  }
  if (recurrence === 'monthly') {
    return { dayOfMonth: typedDay.getDate() }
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
interface SeriesSubmitInput extends SeriesRuleFields, TemplateFields {
  readonly title: string
  readonly description?: string
  readonly freq: RecurrenceFrequency
  readonly startMinutes: number
  readonly durationMin: number
  readonly timeZone: string
  readonly anchorStartAt: string
  readonly until: Date | null
}

/** Maps a recurring proposal onto `createSeries`' input shape (see module doc above). */
function buildSeriesInput(
  input: RecurringProposalInput,
  anchorStart: Date,
  durationMin: number,
): SeriesSubmitInput {
  const startMinutes = minutesSinceMidnight(input.start)
  // A time typed in a spring-forward gap builds past it, so the instant no longer
  // reads as typed (#628): anchor where generation puts the slot, as the dialog does.
  const anchorInstant = anchorStart.toISOString()
  const inGap =
    anchorStart.getHours() * MINUTES_PER_HOUR + anchorStart.getMinutes() !== startMinutes
  return {
    title: input.title,
    ...(input.description !== undefined && { description: input.description }),
    ...templateFields(input.details, input.color),
    freq: input.recurrence,
    ...buildSeriesRuleFields(input.recurrence, input.recurrenceDays, input.date),
    startMinutes,
    durationMin,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    anchorStartAt: inGap
      ? wallClockSlotStart(anchorInstant, { startMinutes, durationMin })
      : anchorInstant,
    until:
      input.recurrenceCount !== undefined
        ? localEndOfDay(computeUntilFromCount(input.date, input.recurrence, input.recurrenceCount))
        : null,
  }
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
  readonly append?: (message: ChatAppendMessage) => void
  readonly preview?: React.ReactNode // Task 8 slots DayProposalPreview here (popup only)
  /** The proposal day's local range — the one `dayLookup` was fetched with. */
  readonly dayRange: DayRange
  /** That day's events, looked up ONCE by the parent (`useDayEvents`, cybond-specs#9). */
  readonly dayLookup: DayLookup
}

type CardState = 'pending' | 'denying' | 'confirmed' | 'denied' | 'error'

const NO_OVERLAPS: readonly DayEvent[] = []
const CHECKING_DAY_TEXT = 'Checking your day…'

/** `This overlaps a fixed event: Work.` — names every overlapped fixed event. */
function fixedWarning(overlaps: readonly DayEvent[]): string {
  const names = overlaps.map((event) => event.title).join(', ')
  return overlaps.length === 1
    ? `This overlaps a fixed event: ${names}.`
    : `This overlaps fixed events: ${names}.`
}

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
  append,
  preview,
  dayRange,
  dayLookup,
}: EventProposalCardProps): React.JSX.Element {
  const [state, setState] = React.useState<CardState>('pending')
  const [reason, setReason] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [overlapDismissed, setOverlapDismissed] = React.useState(false)
  // A one-off time the spring change skips in this browser's zone: a create would land at the wrong time.
  const [skippedTime, setSkippedTime] = React.useState<string | null>(null)
  const confirmRef = React.useRef<HTMLButtonElement>(null)
  const denyRef = React.useRef<HTMLButtonElement>(null)
  // Every line this card sends names the proposal (cybond-specs#52).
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

  async function handleConfirm(): Promise<void> {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const skipped = skippedProposalTime(browserZone, { date, start, end, recurrence })
    if (skipped !== null) {
      setSkippedTime(skipped)
      return
    }
    setSubmitting(true)
    const anchorStart = localDateTime(date, start)
    const anchorEnd = localDateTime(date, end)
    // No recurrence → the plain single-event path (createEvent), byte-unchanged.
    // A recurrence proposal now creates a REAL event series (createSeries) —
    // the sliding-window generation sweep materialises its occurrences server-
    // side; there is no more client-side occurrence fan-out. Neither payload
    // carries `visibility`: both actions fall back to the account default
    // (calendarPrefs.defaultVisibility) when it is omitted.
    let result: Awaited<ReturnType<typeof createSeries>> | Awaited<ReturnType<typeof createEvent>>
    try {
      result = recurrence
        ? await createSeries(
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
              anchorStart,
              // The typed wall-clock length: the built instants misread a gap (#628).
              minutesSinceMidnight(end) - minutesSinceMidnight(start),
            ),
          )
        : await createEvent({
            title,
            startAt: anchorStart.toISOString(),
            endAt: anchorEnd.toISOString(),
            ...(description !== undefined && { description }),
            ...templateFields(details, color),
          })
    } catch (error) {
      // Signed out or an older build (cybond-specs#49): the shared notice says
      // what to do and the proposal stays open, since a retry here fails again.
      if (noticeActionError(error)) return
      result = { error: 'Request failed' }
    } finally {
      setSubmitting(false)
    }
    if ('error' in result) {
      setState('error')
      return
    }
    setState('confirmed')
    append?.({ role: 'user', content: confirmedLine(summary) })
    onConfirmed(
      recurrence
        ? undefined
        : {
            id: result.data.id,
            title,
            start: anchorStart.toISOString(),
            end: anchorEnd.toISOString(),
          },
    )
  }

  const confirm = useTrackedSave(handleConfirm)

  function handleDenyClick(): void {
    setState('denying')
  }

  function handleCancel(): void {
    setState('pending')
    setReason('')
  }

  function handleSend(): void {
    setState('denied')
    append?.({ role: 'user', content: denyLine(summary, reason), reason })
    onDenied(reason)
  }

  const timeLabel = `${date} · ${start}–${end}`
  const recurrenceSummary = recurrence
    ? buildRecurrenceSummary(recurrence, recurrenceDays, recurrenceCount)
    : null
  const showActions = state === 'pending' || state === 'denying'
  const warnFixed = showActions && fixedOverlaps.length > 0 && !overlapDismissed
  const checkingDay = dayLookup.status === 'loading'
  // The first render reads false, so the status region mounts EMPTY and the
  // "Checking your day…" text is a later insertion into it: a live region
  // mounted with its text already in it is not announced.
  const checkingAnnounced = React.useDeferredValue(checkingDay, false)
  const warning = warnFixed ? fixedWarning(fixedOverlaps) : null
  const statusText =
    warning ?? (showActions && checkingDay && checkingAnnounced ? CHECKING_DAY_TEXT : null)

  // Focus is deliberately NOT moved when the warning arrives. ✓ is never on
  // screen before it (loading shows no ✓, the lookup runs once, a failed lookup
  // never warns), so the only action that can hold focus is ✗ Deny, which stays
  // mounted: nothing is lost, and moving focus would turn an Enter meant for
  // Deny into "Add anyway". The status region announces the warning, and "Add
  // anyway" is the next Tab stop after Deny.

  // "Add anyway" unmounts itself; hand focus to the Confirm button it reveals.
  React.useEffect(() => {
    if (overlapDismissed) confirmRef.current?.focus()
  }, [overlapDismissed])

  // A skipped time unmounts the Confirm button just pressed; hand focus to Deny.
  React.useEffect(() => {
    if (skippedTime !== null) denyRef.current?.focus()
  }, [skippedTime])

  return (
    <Card className="shadow-sm">
      <CardContent className="pt-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-card-foreground truncate text-sm font-medium">{title}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">{timeLabel}</p>
            {recurrenceSummary && (
              <p className="text-muted-foreground mt-0.5 text-xs">{recurrenceSummary}</p>
            )}
            {description && <p className="text-muted-foreground mt-1 text-xs">{description}</p>}
            {templateName && (
              <p className="text-muted-foreground mt-1 text-xs">{`From template: ${templateName}`}</p>
            )}
          </div>

          {showActions ? (
            <div className="flex shrink-0 items-center gap-3">
              {!checkingDay && !warnFixed && skippedTime === null && (
                <Button
                  ref={confirmRef}
                  variant="ghost"
                  size="icon"
                  aria-label={`Confirm: ${title}`}
                  onClick={confirm}
                  disabled={submitting}
                  className={CONFIRM_BUTTON_CLASS}
                >
                  <Check className="h-4 w-4" />
                </Button>
              )}
              <Button
                ref={denyRef}
                variant="ghost"
                size="icon"
                aria-label={`Deny: ${title}`}
                onClick={handleDenyClick}
                disabled={submitting}
                className={DENY_BUTTON_CLASS}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ) : state === 'confirmed' ? (
            <Badge variant="outline" className={ACCEPTED_BADGE_CLASS}>
              Added
            </Badge>
          ) : state === 'denied' ? (
            <Badge variant="outline" className={DECLINED_BADGE_CLASS}>
              Declined
            </Badge>
          ) : (
            <Button
              variant="outline"
              size="sm"
              aria-label="Retry"
              onClick={confirm}
              disabled={submitting}
              className="shrink-0"
            >
              Retry
            </Button>
          )}
        </div>

        {/* The card's ONE status region ("Checking your day…", then the warning).
            Always mounted (and never display:none) so it is a live region before
            any text arrives; the text sits in a span keyed by it, so each new
            message is a new node and is announced. Empty, it has no height. */}
        <div className={cn('flex flex-wrap items-center gap-2', statusText !== null && 'mt-3')}>
          {warning !== null && (
            <TriangleAlert className="text-foreground h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <p
            role="status"
            data-testid="fixed-warning"
            className="text-foreground min-w-0 flex-1 text-xs"
          >
            {statusText !== null && (
              <span
                key={statusText}
                className={warning === null ? 'text-muted-foreground' : undefined}
              >
                {statusText}
              </span>
            )}
          </p>
          {warning !== null && (
            <Button variant="outline" size="sm" onClick={() => setOverlapDismissed(true)}>
              Add anyway
            </Button>
          )}
        </div>

        {preview && <div className="mt-3">{preview}</div>}

        {showActions && skippedTime !== null && (
          <p role="alert" className="text-destructive-text mt-2 text-sm">
            {`${skippedTime} doesn't exist on ${date} because the clocks change that night. Deny this and ask Cy for another time.`}
          </p>
        )}

        {state === 'error' && (
          <p role="alert" className="text-destructive-text mt-2 text-sm">
            Couldn&apos;t create the event. Try again.
          </p>
        )}

        {state === 'denying' && (
          <div className="mt-3 space-y-2">
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why not? (optional)"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" aria-label="Cancel" onClick={handleCancel}>
                Cancel
              </Button>
              <Button size="sm" aria-label="Send" onClick={handleSend}>
                Send
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
