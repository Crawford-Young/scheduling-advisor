import {
  contextClock,
  contextData,
  formatContextSeriesLine,
  formatContextStart,
  type ContextSeries,
} from '@/lib/chat/context-format'

/**
 * The note Cy reads when a turn retries a reply that was cut off: what changed
 * on the calendar since the question, so it finishes the rest and repeats
 * nothing. Pure, no database and no auth: the caller reads the changes
 * (`src/server/queries/chat-retry.ts`) and gives each its ref for this turn.
 * It never says who made a change: the first reply, the person in another tab
 * and a card confirmed late all look the same from here.
 */

/** Changes listed before "+N more". */
export const MAX_RETRY_NOTE_LINES = 20
const NO_START = 'no start'
const NOT_TWICE =
  "Don't propose the same addition or the same change again. An event or series listed here may still lack part of what was asked: propose that part."
const ENTRIES_COUNT_ONCE =
  'Each logged entry counts once: when the person asked for more like it than are listed, propose the rest.'
const CHANGED_HEADING = 'Changed on the calendar since this question'

export interface RetryNoteEvent {
  /** The event's ref for this turn (`turn-refs.ts`), never its id. */
  readonly ref: string
  readonly title: string
  readonly startAt: Date | null
  readonly allDay: boolean
  readonly change: 'added' | 'changed'
}

export interface RetryNoteMeasureEntry {
  readonly measureName: string
  /** The value in the person's units, e.g. from `formatMeasureValue`. */
  readonly amount: string
  readonly localDate: string
}

export interface RetryNoteInput {
  /** The zone the context block shows starts in. */
  readonly timeZone: string
  readonly events: readonly RetryNoteEvent[]
  /** Series created since the question. */
  readonly series: readonly ContextSeries[]
  readonly measureEntries: readonly RetryNoteMeasureEntry[]
}

function startLabel({ startAt, allDay }: RetryNoteEvent, timeZone: string): string {
  if (startAt === null) return NO_START
  return formatContextStart(startAt, allDay, contextClock(startAt, timeZone))
}

function eventLine(event: RetryNoteEvent, timeZone: string): string {
  const start = startLabel(event, timeZone)
  return `  [${event.ref}] ${contextData(event.title)} · ${start} — ${event.change}`
}

function measureLine({ measureName, amount, localDate }: RetryNoteMeasureEntry): string {
  return `  ${contextData(measureName)}: ${contextData(amount)} on ${localDate} — logged`
}

/** Every change on its own line: what was added first, so the cap drops edits before it. */
function changeLines({ timeZone, events, series, measureEntries }: RetryNoteInput): string[] {
  const eventLines = (change: RetryNoteEvent['change']): string[] =>
    events.filter((event) => event.change === change).map((event) => eventLine(event, timeZone))
  return [
    ...eventLines('added'),
    ...series.map((entry) => `${formatContextSeriesLine(entry)} — added`),
    ...measureEntries.map(measureLine),
    ...eventLines('changed'),
  ]
}

function changedSection(input: RetryNoteInput): string[] {
  const lines = changeLines(input)
  if (lines.length === 0) return [`${CHANGED_HEADING}: none.`]
  const hidden = lines.length - MAX_RETRY_NOTE_LINES
  return [
    `${CHANGED_HEADING} (your first reply, the person or another tab may have made these):`,
    ...lines.slice(0, MAX_RETRY_NOTE_LINES),
    ...(hidden > 0 ? [`  +${hidden} more`] : []),
    NOT_TWICE,
    ...(input.measureEntries.length > 0 ? [ENTRIES_COUNT_ONCE] : []),
  ]
}

export function formatRetryNote(input: RetryNoteInput): string {
  return [
    'This is a second try at the newest message: the first reply to it was cut off.',
    ...changedSection(input),
    'Propose only what is missing from what the newest message asks for, each change once: a card already in this reply waits for the person. If nothing is missing, say what is done.',
    'An event the person asked to remove that is not listed anywhere may already be gone: call getWeekSchedule for its week before you say so.',
  ].join('\n')
}
