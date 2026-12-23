import type { ActionCardChanges } from '@/lib/chat/action-card-view'
import { alreadyDone, type AlreadyDone } from '@/lib/chat/already-done'
import {
  SERIES_LABEL_USE_24H,
  contextClock,
  contextData,
  formatContextStart,
} from '@/lib/chat/context-format'
import type { MeasureEntryProposal, ProposalMeasure } from '@/lib/chat/measure-proposal'
import { missingDetails } from '@/lib/chat/retry-details'
import { formatRetryNote } from '@/lib/chat/retry-note'
import type { TurnRefs } from '@/lib/chat/turn-refs'
import { WEEKDAY_ORDER, type DayOfWeek, type RecurrenceFrequency } from '@/lib/chat/weekdays'
import { formatSeriesLabel } from '@/lib/pattern-label'
import { parseModelDetailBlocks, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { canonicalEntryValue } from '@/lib/schemas/goals'
import { wallClockToUtc } from '@/lib/series-generation'
import { formatMeasureValue } from '@/lib/units'
import type { ChatTargetRow } from '@/server/chat-action-writes'
import {
  eventUpdatedAt,
  readChangesSince,
  savedEventSince,
  savedMeasureEntrySince,
  savedSeriesSince,
} from '@/server/queries/chat-retry'
import { getUnitPrefs } from '@/server/queries/goals'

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
    startMinutes,
    startsAt: anchor,
  })
  if (saved === null) return null
  // The card's monthly series is by day of the month, never by nth weekday.
  if (freq === 'monthly' && saved.dayOfMonth !== day.getUTCDate()) return null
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

/** The entry `proposeMeasureEntry` was asked for, when it is logged since the question. */
export async function savedEntry(
  { userId, since }: RetryTurn,
  { dimension }: ProposalMeasure,
  { measureId, measureName, value, unit, date, amount }: MeasureEntryProposal,
): Promise<AlreadyDone | null> {
  const canonical = canonicalEntryValue(dimension, value, unit)
  if ('error' in canonical) return null
  const saved = await savedMeasureEntrySince(userId, since, {
    measureId,
    value: canonical.value,
    localDate: date,
  })
  if (saved === null) return null
  return alreadyDone(
    `Already logged: ${contextData(amount)} for ${contextData(measureName)} on ${date}. ${NOT_AGAIN}`,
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

/**
 * The blocks to add that the event does not hold yet. Only an event written
 * since the question can hold the cut reply's own, so on any other all of them
 * are added; a stored list that cannot be read is left to the append's refusal.
 */
async function detailsToAdd(
  { userId, since }: RetryTurn,
  id: string,
  stored: unknown,
  requested: readonly DetailBlock[],
): Promise<readonly DetailBlock[]> {
  const updatedAt = await eventUpdatedAt(userId, id)
  if (updatedAt === null || updatedAt < since) return requested
  const parsed = parseModelDetailBlocks(stored ?? [], () => {})
  return parsed.success ? missingDetails(parsed.data, requested) : requested
}

/** What is left of an update to propose: its changes, and the blocks to add when it has any. */
export interface UpdateLeft<T> {
  readonly changes: T
  readonly details: readonly DetailBlock[] | undefined
}

/** What is left of a `proposeAction` update of the caller's own event. */
export async function updateLeft<T extends ActionCardChanges>(
  turn: RetryTurn,
  target: { readonly id: string; readonly row: ChatTargetRow },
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
 * What changed since the question, as the note a Retry opens with
 * (`formatRetryNote`). Call it once the context block is built: it takes refs
 * from the same table, and the context's own must keep their numbers.
 */
export async function buildRetryNote({
  userId,
  since,
  timeZone,
  refs,
}: RetryTurn): Promise<string> {
  const changes = await readChangesSince(userId, since)
  // The person's own units, read only when there is an entry to word.
  const prefs = changes.measureEntries.length === 0 ? null : await getUnitPrefs()
  return formatRetryNote({
    timeZone,
    events: changes.events.map((event) => ({ ...event, ref: refs.events.refFor(event.id) })),
    series: changes.series.map((series) => ({
      ref: refs.series.refFor(series.id),
      title: series.title,
      label: formatSeriesLabel(series, SERIES_LABEL_USE_24H),
    })),
    measureEntries: changes.measureEntries.map((entry) => ({
      measureName: entry.measureName,
      amount: formatMeasureValue(entry.dimension, entry.value, prefs!, entry.freeUnit),
      localDate: entry.localDate,
    })),
  })
}
