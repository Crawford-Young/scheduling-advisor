// cybond-specs#50: pressing Confirm on a proposal card sends the model a user
// turn saying the write already happened. The person never typed it, so no
// screen shows it. It is stored as plain text like any turn, so the text is
// what identifies it, live and after a reload. Client-safe: no server imports.
// cybond-specs#52: every line a card sends is built here, and names what the
// card proposed.

import { MAX_BULK_ACTIONS } from '@/lib/chat/action-refusals'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'

/** How a confirm signal starts; the cards build it and the system prompt reads it. */
export const CONFIRMED_SIGNAL_PREFIX = '[CONFIRMED] '

/** Whether a user turn's text is a signal for the model only. */
export function isHiddenSignal(text: string): boolean {
  return text.startsWith(CONFIRMED_SIGNAL_PREFIX)
}

/** The line a card sends when the person declines it and nothing names the proposal. */
export const DENY_SIGNAL = '[DENY]'

/** How an action card's confirm line starts; the model then makes the confirmed change. */
export const CONFIRM_SIGNAL_PREFIX = '[CONFIRM] '

/** Sits between the summary and the person's words in a reasoned denial. */
const DENY_REASON_MARKER = ' reason: '
/** The marker's colon, also where two markers share a space. */
const MARKER_IN_SUMMARY = / reason:(?= )/g

/** How a denial that names its proposal starts. */
export const DENY_SIGNAL_PREFIX = `${DENY_SIGNAL} `

/**
 * How every line a card sends starts. The replayed history window never opens
 * on one (cybond-specs#52): a card line answers the turn before it.
 */
export const CARD_LINE_PREFIXES = [
  CONFIRM_SIGNAL_PREFIX,
  CONFIRMED_SIGNAL_PREFIX,
  DENY_SIGNAL,
] as const

/** Whether a user turn's text is a line a card sent, not typed words. */
export function isCardLine(text: string): boolean {
  return CARD_LINE_PREFIXES.some((prefix) => text.startsWith(prefix))
}

const RECURRING_NOTE = ' (recurring)'
const SUMMARY_PART_SEPARATOR = ' · '
export const CLIPPED_MARK = '…'
/** A line break, with any spaces around it: a record line holds one card. */
const LINE_BREAK = /\s*[\r\n]+\s*/g
/** The first half of a surrogate pair, left at the end of a cut that split the pair. */
const TRAILING_HIGH_SURROGATE = /[\uD800-\uDBFF]$/

/** The day and times an event line ends with, at their longest. */
const LONGEST_EVENT_TAIL = ` — 2000-01-01 00:00–00:00${RECURRING_NOTE}`

/**
 * The longest summary a card names: an event title at its cap plus the day,
 * the times and the recurring note. A measure line is shorter (its amount and
 * name are capped well below an event title).
 */
export const MAX_CARD_SUMMARY_LENGTH = MAX_TITLE_LENGTH + LONGEST_EVENT_TAIL.length

/** A little room past the longest card line, so a small wording change still fits. */
const RECORD_ONLY_HEADROOM = 16

/**
 * cybond-specs#52: a record-only line skips the balance check, so one longer
 * than any card builds takes the normal paid path instead of being stored free.
 */
export const MAX_RECORD_ONLY_LINE_LENGTH =
  CONFIRMED_SIGNAL_PREFIX.length + MAX_CARD_SUMMARY_LENGTH + RECORD_ONLY_HEADROOM

export interface EventCardFields {
  readonly title: string
  readonly date: string
  readonly start: string
  readonly end: string
  readonly recurring: boolean
}

export interface HabitCardSession {
  readonly day: string
  readonly start: string
  readonly end: string
}

export interface HabitCardFields {
  readonly title: string
  readonly date: string
  readonly sessions: readonly HabitCardSession[]
}

export interface MeasureCardFields {
  readonly amount: string
  readonly measureName: string
  readonly date: string
}

export interface ActionCardFields {
  readonly action: string
  readonly date?: string
  readonly time?: string
  readonly detail?: string
}

/** What an event card proposes: `<title> — <date> <start>–<end>`, noting a series. */
export function eventCardSummary({ title, date, start, end, recurring }: EventCardFields): string {
  return `${title} — ${date} ${start}–${end}${recurring ? RECURRING_NOTE : ''}`
}

/** What a habit card proposes: `<title> — habit from <date>, Mon 18:00–18:30, …`. */
export function habitCardSummary({ title, date, sessions }: HabitCardFields): string {
  const times = sessions.map(({ day, start, end }) => `${day} ${start}–${end}`)
  return [`${singleLine(title)} — habit from ${date}`, ...times].join(', ')
}

/** What a measure card proposes (`Log …`), or what it saved once confirmed (`Logged …`). */
export function measureCardSummary(
  { amount, measureName, date }: MeasureCardFields,
  logged: boolean,
): string {
  return `${logged ? 'Logged' : 'Log'} ${amount} for ${measureName} on ${date}`
}

/** What an action card shows: the action, then its day, time and detail when it has them. */
export function actionCardSummary({ action, date, time, detail }: ActionCardFields): string {
  return [action, date, time, detail].filter(Boolean).join(SUMMARY_PART_SEPARATOR)
}

/**
 * `text` on one line, each line break (a title may hold one) read as a space,
 * so a title can never start a `[CONFIRMED]` line its card did not send.
 */
export function singleLine(text: string): string {
  return text.replace(LINE_BREAK, ' ')
}

/**
 * A summary on one line, cut to what a record-only line has room for, by code
 * point: a cut that falls between the two halves of a surrogate pair (an
 * emoji) drops the pair whole. A lone half is no text, and Postgres refuses to
 * read it back out of the json column, which would break every later turn of
 * the chat.
 */
function clipped(text: string): string {
  const summary = singleLine(text)
  if (summary.length <= MAX_CARD_SUMMARY_LENGTH) return summary
  const cut = summary.slice(0, MAX_CARD_SUMMARY_LENGTH - CLIPPED_MARK.length)
  return `${cut.replace(TRAILING_HIGH_SURROGATE, '')}${CLIPPED_MARK}`
}

/** The line a card sends once its write has happened. */
export function confirmedLine(summary: string): string {
  return `${CONFIRMED_SIGNAL_PREFIX}${clipped(summary)}`
}

/** Starts each later line of a "Confirm all" signal. */
const NEXT_CONFIRMED_LINE = `\n${CONFIRMED_SIGNAL_PREFIX}`

/**
 * The one line "Confirm all" sends (cybond-specs#50): each done card's
 * confirmed line, one per row, so a batch costs one turn and one history row.
 */
export function confirmedLines(summaries: readonly string[]): string {
  return summaries.map(confirmedLine).join('\n')
}

/** How the reply of a turn that stopped at a card names each proposal. */
export const PROPOSED_PREFIX = 'Proposed: '

/**
 * One proposal a turn ended at, as the server stores it after any text of the
 * reply (cybond-specs#52): the history's trace of what the card showed, for the
 * next request and for a reload. It is an assistant row, so it is never a card
 * line. `detail` is what the summary can only count (a check-in's numbers per
 * item) and is never cut: the next request must be able to change one of them.
 */
export function proposedLine(summary: string, detail = ''): string {
  const line = `${PROPOSED_PREFIX}${clipped(summary)}`
  return detail === '' ? line : `${line}. ${singleLine(detail)}`
}

/** The line an action card sends on Confirm: the model makes the change it names, so it is whole. */
export function confirmLine(summary: string): string {
  return `${CONFIRM_SIGNAL_PREFIX}${summary}`
}

/**
 * Whether a user turn is the `[CONFIRM] <summary>` line an older action card
 * sends (cybond-specs#52): the one turn whose request may run Cy's
 * updateEvent and deleteEvent. The summary is not matched against the call:
 * an older card's words were the model's own, so they name no event reliably.
 */
export function isConfirmSignal(text: string): boolean {
  return (
    text.startsWith(CONFIRM_SIGNAL_PREFIX) && text.slice(CONFIRM_SIGNAL_PREFIX.length).trim() !== ''
  )
}

/**
 * The line a card sends on Deny. It names the proposal, since a turn that
 * ended at the card left the model no other trace of it, then the reason. With
 * no reason, a title that holds the marker loses its colon: the line would
 * otherwise read as a reason the person never gave, and ask the model for a
 * reply.
 */
export function denyLine(summary: string, reason: string): string {
  const named = summary ? `${DENY_SIGNAL_PREFIX}${clipped(summary)}` : DENY_SIGNAL
  return reason
    ? `${named}${DENY_REASON_MARKER}${reason}`
    : named.replace(MARKER_IN_SUMMARY, ' reason')
}

/** What a deny line holds. */
export interface DeniedParts {
  readonly summary: string
  readonly reason: string
}

/**
 * What a deny line names and why, each empty when the line has none; null for
 * any other text. The reason comes last, so the split is at the last marker: a
 * summary holding the marker text stays whole.
 */
export function deniedParts(text: string): DeniedParts | null {
  if (text !== DENY_SIGNAL && !text.startsWith(DENY_SIGNAL_PREFIX)) return null
  const marker = text.lastIndexOf(DENY_REASON_MARKER)
  return {
    summary: text.slice(DENY_SIGNAL.length, marker === -1 ? undefined : marker).trim(),
    reason: marker === -1 ? '' : text.slice(marker + DENY_REASON_MARKER.length).trim(),
  }
}

/** How a user row holding a deny line reads in its chat bubble. */
const DECLINED_LABEL = 'Declined'
const DECLINED_REASON_LABEL = 'Reason: '

/**
 * cybond-specs#52: the words a user row shows in its chat bubble. A stored
 * deny line reads as plain words: `Declined: <summary>`, then the reason on its
 * own line when one was given; the bare `[DENY]` older cards sent reads
 * `Declined`. Display only: the stored row, and what the model reads, keep the
 * line as it was sent. Any other text shows as it was typed.
 */
export function userBubbleText(text: string): string {
  const denied = deniedParts(text)
  if (denied === null) return text
  const { summary, reason } = denied
  const declined = summary ? `${DECLINED_LABEL}: ${summary}` : DECLINED_LABEL
  return reason ? `${declined}\n${DECLINED_REASON_LABEL}${reason}` : declined
}

/**
 * cybond-specs#52: whether a card line only records an outcome. The card has
 * already written (or the person declined with nothing to add), so the server
 * stores the line for the next turn's history and asks the model nothing. The
 * bare `[DENY]` older cards sent still counts. A reasoned denial, or any line
 * longer than a card builds, gets a model call. A longer "Confirm all" line
 * (cybond-specs#50) counts when each of its lines, at most one batch of
 * them, is one a single card could send.
 */
export function isRecordOnlySignal(text: string): boolean {
  if (text.length > MAX_RECORD_ONLY_LINE_LENGTH) return isConfirmedLines(text)
  if (text === DENY_SIGNAL) return true
  if (text.startsWith(DENY_SIGNAL_PREFIX)) {
    return text.slice(DENY_SIGNAL_PREFIX.length).trim() !== '' && !text.includes(DENY_REASON_MARKER)
  }
  return text.startsWith(CONFIRMED_SIGNAL_PREFIX) && text.length > CONFIRMED_SIGNAL_PREFIX.length
}

/** Whether a long text is a "Confirm all" line: one batch of single confirmed lines. */
function isConfirmedLines(text: string): boolean {
  if (!text.startsWith(CONFIRMED_SIGNAL_PREFIX)) return false
  const lines = text.slice(CONFIRMED_SIGNAL_PREFIX.length).split(NEXT_CONFIRMED_LINE)
  return (
    lines.length <= MAX_BULK_ACTIONS &&
    lines.every(
      (line) =>
        line !== '' && CONFIRMED_SIGNAL_PREFIX.length + line.length <= MAX_RECORD_ONLY_LINE_LENGTH,
    )
  )
}
