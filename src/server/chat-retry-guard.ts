import type { ActionCardChanges } from '@/lib/chat/action-card-view'
import { alreadyDone, type AlreadyDone } from '@/lib/chat/already-done'
import {
  SERIES_LABEL_USE_24H,
  contextClock,
  contextData,
  formatContextStart,
} from '@/lib/chat/context-format'
import { startMatches, titleMatches, type EventTargetExpectation } from '@/lib/chat/event-target'
import type { MeasureEntryProposal, ProposalMeasure } from '@/lib/chat/measure-proposal'
import { missingDetails } from '@/lib/chat/retry-details'
import { formatRetryNote } from '@/lib/chat/retry-note'
import type { TurnRefs } from '@/lib/chat/turn-refs'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { formatSeriesLabel } from '@/lib/pattern-label'
import { parseStoredDetails, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { canonicalEntryValue } from '@/lib/schemas/goals'
import { wallClockToUtc } from '@/lib/series-generation'
import type { ChatTargetRow } from '@/server/chat-action-writes'
import {
  eventUpdatedAt,
  readChangesSince,
  savedEventSince,
  savedSeriesSince,
} from '@/server/queries/chat-retry'

// What a Retry of a cut-off Cy reply checks before it draws a card, and the
// note it opens with (docs/agents/chat.md). A PLAIN module, never a server
// action and never client-reachable: `userId` is the chat route's session id.
// It writes nothing. Each check answers `AlreadyDone` only when the whole
// requested change is there; anything less is still proposed.

const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000

/** The turn a check runs in. `since` is when the question it retries was asked. */
export interface RetryTurn {
  readonly userId: string
  readonly since: Date
  readonly timeZone: string
  readonly refs: TurnRefs
}

/** The `proposeEvent` fields that say which event or series it is. */
export interface ProposedEventFields {
  readonly title: string
  readonly date: string
  readonly start: string
  readonly recurrence?: RecurrenceFrequency
  readonly recurrenceDays?: readonly DayOfWeek[]
}

/** The proposal's calendar day, the start it names and the instants the card saves. */
interface ProposedStart {
  /** The day at midnight UTC: read its parts with the getUTC methods. */
  readonly day: Date
  readonly startMinutes: number
  readonly eventStart: Date
  /** Where a series puts its first start, stored as its anchor. */
  readonly anchor: Date
}

/**
 * The instants the event card saves for a date and time, worked out as it does
 * (event-proposal-card.tsx). They differ only for a time the clocks skip that
 * day: one event lands past the gap by as much as it was typed into it, a
 * series on the first instant after it.
 */
function proposedStart({ date, start }: ProposedEventFields, timeZone: string): ProposedStart {
  const [year, month, dayOfMonth] = date.split('-').map(Number)
  const [hour, minute] = start.split(':').map(Number)
  const startMinutes = hour! * MINUTES_PER_HOUR + minute!
  const instant = (h: number, m: number): Date =>
    wallClockToUtc(timeZone, year!, month! - 1, dayOfMonth!, h, m, 0, 0)
  const anchor = instant(hour!, minute!)
  const skipped = contextClock(anchor, timeZone).formatTime(anchor) !== start
  return {
    day: new Date(Date.UTC(year!, month! - 1, dayOfMonth!)),
    startMinutes,
    eventStart: skipped ? new Date(instant(0, 0).getTime() + startMinutes * MS_PER_MINUTE) : anchor,
    anchor,
  }
}

const NOT_AGAIN = "Don't propose it again."

function startLabel(instant: Date, timeZone: string): string {
  return formatContextStart(instant, false, contextClock(instant, timeZone))
}

async function savedEvent(
  { userId, since, timeZone, refs }: RetryTurn,
  proposal: ProposedEventFields,
): Promise<AlreadyDone | null> {
  const { eventStart } = proposedStart(proposal, timeZone)
  const saved = await savedEventSince(userId, since, {
    title: proposal.title,
    startAt: eventStart,
  })
  // A proposed event always has a time, so an all-day one is another event.
  if (saved === null || saved.allDay) return null
  const end = saved.endAt === null ? '' : ` to ${startLabel(saved.endAt, timeZone)}`
  return alreadyDone(
    `Already on the calendar: [${refs.events.refFor(saved.id)}] ${contextData(saved.title)} · ${startLabel(eventStart, timeZone)}${end}. ${NOT_AGAIN} If the person asked for another end, propose that change to this event.`,
  )
}

async function savedSeries(
  { userId, since, timeZone, refs }: RetryTurn,
  proposal: ProposedEventFields,
  freq: RecurrenceFrequency,
): Promise<AlreadyDone | null> {
  const { day, startMinutes, anchor } = proposedStart(proposal, timeZone)
  const named = (proposal.recurrenceDays ?? []).map((token) => WEEKDAY_ORDER.indexOf(token))
  const weekdays = named.length > 0 ? named : [day.getUTCDay()]
  const saved = await savedSeriesSince(userId, since, {
    title: proposal.title,
    freq,
    weekdays: freq === 'weekly' ? weekdays : null,
    // The card's monthly series is by day of the month, never by nth weekday.
    dayOfMonth: freq === 'monthly' ? day.getUTCDate() : null,
    startMinutes,
    startsAt: anchor,
  })
  if (saved === null) return null
  const label = formatSeriesLabel(saved, SERIES_LABEL_USE_24H)
  return alreadyDone(
    `Already on the calendar: the series [${refs.series.refFor(saved.id)}] ${contextData(saved.title)} — ${contextData(label)}, first on ${startLabel(anchor, timeZone)}. ${NOT_AGAIN} If its length or its end is not what the person asked for, tell them.`,
  )
}

/** The event or series `proposeEvent` was asked for, when it is there since the question. */
export async function savedProposal(
  turn: RetryTurn,
  proposal: ProposedEventFields,
): Promise<AlreadyDone | null> {
  return proposal.recurrence === undefined
    ? savedEvent(turn, proposal)
    : savedSeries(turn, proposal, proposal.recurrence)
}

/** A measure entry logged since the question: `getCyEntriesSince` reads it for the chat tools. */
export interface EntrySince {
  readonly measureId: string
  readonly measureName: string
  /** In the measure's canonical unit. */
  readonly value: number
  readonly localDate: string
  readonly amount: string
}

/** How many calls of the turn the saved entries have answered, by what they log. */
export type AnsweredEntries = Map<string, number>

/**
 * The entry `proposeMeasureEntry` was asked for, when it is among those logged
 * since. Each saved entry answers one call of the turn, counted in `answered`:
 * with "2 at lunch and 2 at dinner" and one of them saved, the second call
 * still draws its card. Nothing is awaited between the count and its update,
 * so parallel calls of one step never share an entry.
 */
export function savedEntry(
  entries: readonly EntrySince[],
  answered: AnsweredEntries,
  { dimension }: ProposalMeasure,
  { measureId, measureName, value, unit, date, amount }: MeasureEntryProposal,
): AlreadyDone | null {
  const canonical = canonicalEntryValue(dimension, value, unit)
  if ('error' in canonical) return null
  const logged = entries.filter(
    (entry) =>
      entry.measureId === measureId && entry.value === canonical.value && entry.localDate === date,
  ).length
  const key = JSON.stringify([measureId, canonical.value, date])
  const used = answered.get(key) ?? 0
  if (used >= logged) return null
  answered.set(key, used + 1)
  return alreadyDone(
    `Already logged: ${contextData(amount)} for ${contextData(measureName)} on ${date}. Propose another like it only if the person asked for more of them than are logged or already on a card in this reply.`,
  )
}

const timeOf = (instant: string | undefined): number | undefined =>
  instant === undefined ? undefined : new Date(instant).getTime()

/** Whether the row has every requested value; an empty text is one that is not set. */
function holdsAll(row: ChatTargetRow, changes: Omit<ActionCardChanges, 'addDetails'>): boolean {
  const { title, startAt, endAt, allDay, color, location, description, status } = changes
  const pairs: ReadonlyArray<readonly [asked: unknown, stored: unknown]> = [
    [title?.slice(0, MAX_TITLE_LENGTH), row.title],
    [timeOf(startAt), row.startAt?.getTime()],
    [timeOf(endAt), row.endAt?.getTime()],
    [allDay, row.allDay],
    [color, row.color],
    [location, row.location],
    [description, row.description],
    [status, row.status],
  ]
  return pairs.every(([asked, stored]) => asked === undefined || asked === (stored ?? ''))
}

/** Whether the event was created or changed since the question. */
export async function writtenSince(
  { userId, since }: Pick<RetryTurn, 'userId' | 'since'>,
  id: string,
): Promise<boolean> {
  const updatedAt = await eventUpdatedAt(userId, id)
  return updatedAt !== null && updatedAt >= since
}

/** The caller's own event: its id and its stored row. */
interface RetryTarget {
  readonly id: string
  readonly row: ChatTargetRow
}

/**
 * Whether a call names the event as it was before the very change it asks for,
 * so the row is still the event it means: each part that does not match (the
 * title, the start) already has the value asked for, and the event was written
 * since the question. A mismatch the change does not account for is another
 * event, and stays refused.
 */
export async function namedBeforeChange(
  turn: RetryTurn,
  { id, row }: RetryTarget,
  { expectedTitle, expectedStart }: EventTargetExpectation,
  { title, startAt, allDay }: ActionCardChanges,
): Promise<boolean> {
  const renamed = title !== undefined && holdsAll(row, { title })
  const moved = startAt !== undefined && holdsAll(row, { startAt })
  const startNamed = (shown: ChatTargetRow): boolean =>
    startMatches(shown, expectedStart, turn.timeZone)
  const accounted =
    (renamed || titleMatches(row.title, expectedTitle)) &&
    (moved ||
      startNamed(row) ||
      (allDay === row.allDay && startNamed({ ...row, allDay: !row.allDay })))
  return accounted && (await writtenSince(turn, id))
}

/**
 * The blocks to add that the event does not hold yet. Only an event written
 * since the question can hold the cut reply's own, so on any other all of them
 * are added; a stored list that cannot be read is left to the append's refusal.
 */
async function detailsToAdd(
  turn: RetryTurn,
  id: string,
  stored: unknown,
  requested: readonly DetailBlock[],
): Promise<readonly DetailBlock[]> {
  if (!(await writtenSince(turn, id))) return requested
  return missingDetails(parseStoredDetails(stored, 'event'), requested)
}

/** What is left of an update to propose: its changes, and the blocks to add when it has any. */
export interface UpdateLeft<T> {
  readonly changes: T
  readonly details: readonly DetailBlock[] | undefined
}

/** What is left of a `proposeAction` update of the caller's own event. */
export async function updateLeft<T extends ActionCardChanges>(
  turn: RetryTurn,
  target: RetryTarget,
  changes: T,
  details: readonly DetailBlock[] | undefined,
): Promise<UpdateLeft<Omit<T, 'addDetails'>> | AlreadyDone> {
  const { addDetails, ...fields } = changes
  // `details` is the cleaned `addDetails`: there whenever that is.
  const missing =
    addDetails === undefined
      ? []
      : await detailsToAdd(turn, target.id, target.row.details, details!)
  if (missing.length > 0) return { changes: { ...fields, addDetails: missing }, details: missing }
  if (holdsAll(target.row, fields)) {
    return alreadyDone(`This event already has every change asked for. ${NOT_AGAIN}`)
  }
  return { changes: fields, details: undefined }
}

/** The answer for a delete whose event is gone. */
export const ALREADY_DELETED = alreadyDone('That event is already deleted. Nothing is left to do.')

/**
 * The answer for a delete whose ref this turn never gave: a deleted event is
 * on no context line, so it has none. The ref may also be a wrong one, so this
 * never says the event was deleted.
 */
export const NOT_ON_CALENDAR = alreadyDone(
  'No event has that ref: it is not on the calendar and may already be deleted, so there is nothing to remove. If the event the person means is still listed, or getWeekSchedule for its week shows it, name it by its own ref.',
)

/**
 * What changed since the question, as the note a Retry opens with
 * (`formatRetryNote`). Call it once the context block is built: it takes refs
 * from the same table, and the context's own must keep their numbers.
 */
export async function buildRetryNote(
  { userId, since, timeZone, refs }: RetryTurn,
  measureEntries: readonly EntrySince[],
): Promise<string> {
  const changes = await readChangesSince(userId, since)
  return formatRetryNote({
    timeZone,
    events: changes.events.map((event) => ({ ...event, ref: refs.events.refFor(event.id) })),
    series: changes.series.map((series) => ({
      ref: refs.series.refFor(series.id),
      title: series.title,
      label: formatSeriesLabel(series, SERIES_LABEL_USE_24H),
    })),
    measureEntries,
  })
}
