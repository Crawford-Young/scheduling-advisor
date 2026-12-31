import { z } from 'zod'
import { changesTime } from '@/lib/event-time-change'
import {
  MAX_TITLE_LENGTH,
  createEventSchema,
  eventChangeSchema,
  eventFieldsSchema,
} from '@/lib/schemas/event'
import { ALL_DAY_LABEL, type ContextClock } from '@/lib/chat/context-format'
import type { ActionCardFields } from '@/lib/chat/card-signal'

// cybond-specs#52: what Cy's action card shows is what Confirm writes. The
// card's words are built here from the structured change merged over the
// stored event, in the user's zone, the way the write merges it
// (src/server/core/events.ts, updateEventFor). Nothing the model wrote as
// free text reaches the card. Pure: no database, no server imports.

/** The stored event a proposal targets, as far as the card shows it. */
export interface ActionCardTarget {
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly location: string | null
  readonly description: string | null
  readonly color: string | null
}

/** What a proposed update changes: the proposeAction `changes` keys. */
export interface ActionCardChanges {
  readonly title?: string
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
  readonly color?: string
  readonly location?: string
  readonly description?: string
  readonly status?: 'pending' | 'completed'
  readonly addDetails?: readonly unknown[]
}

export type ActionCardClock = Pick<ContextClock, 'formatDate' | 'formatTime'>

/** The event as the write would leave it, before validation. */
interface MergedEvent {
  readonly title: string
  readonly startAt: string | null
  readonly endAt: string | null
  readonly allDay: boolean
  readonly color: string | null
  readonly location: string | null
  readonly description: string | null
}

/** The keys a move changes; a change to anything else is not only a move. */
const TIME_KEYS: ReadonlySet<string> = new Set(['startAt', 'endAt', 'allDay'])
const PART_SEPARATOR = ' · '
const UNSCHEDULED = 'unscheduled'

/** The change over the stored row, the same merge the write makes. */
function merged(target: ActionCardTarget, changes: ActionCardChanges): MergedEvent {
  return {
    title: (changes.title ?? target.title).slice(0, MAX_TITLE_LENGTH),
    startAt: changes.startAt ?? target.startAt?.toISOString() ?? null,
    endAt: changes.endAt ?? target.endAt?.toISOString() ?? null,
    allDay: changes.allDay ?? target.allDay,
    color: changes.color ?? target.color,
    location: changes.location ?? target.location,
    description: changes.description ?? target.description,
  }
}

/** Why the write would refuse this change, or null when it would take it. */
export function invalidChange(target: ActionCardTarget, changes: ActionCardChanges): string | null {
  // The write's two checks in its order: what was sent, then the merged event.
  // Only a stored title is ever cut to its cap (see `merged`), never a sent one.
  const sent = eventChangeSchema.safeParse(changes)
  if (!sent.success) return z.prettifyError(sent.error)
  // Like the write, end-after-start is checked only when the time changes.
  const schema = changesTime(changes, target) ? createEventSchema : eventFieldsSchema
  const parsed = schema.safeParse(merged(target, changes))
  return parsed.success ? null : z.prettifyError(parsed.error)
}

interface When {
  readonly date: string
  readonly time: string
}

/** An event's day and times in the clock's zone, or null when it has no start. */
function whenOf(
  startAt: string | null,
  endAt: string | null,
  allDay: boolean,
  clock: ActionCardClock,
): When | null {
  if (startAt === null) return null
  const start = new Date(startAt)
  const date = clock.formatDate(start)
  if (allDay) return { date, time: ALL_DAY_LABEL }
  const from = clock.formatTime(start)
  if (endAt === null) return { date, time: from }
  const end = new Date(endAt)
  const endDate = clock.formatDate(end)
  const to = clock.formatTime(end)
  return { date, time: `${from}–${endDate === date ? '' : `${endDate} `}${to}` }
}

function whenText(when: When | null): string {
  return when === null ? UNSCHEDULED : `${when.date} ${when.time}`
}

function textChange(name: string, value: string | undefined): string | null {
  if (value === undefined) return null
  return value === '' ? `Clear ${name.toLowerCase()}` : `${name}: ${value}`
}

function blockCount(count: number): string {
  return `Add ${count} detail block${count === 1 ? '' : 's'}`
}

/** What else an update changes, after its time: one short part per field. */
export function changeParts(changes: ActionCardChanges): string[] {
  return [
    changes.title === undefined ? null : `Rename to ${changes.title}`,
    textChange('Location', changes.location),
    textChange('Description', changes.description),
    changes.color === undefined ? null : `Colour: ${changes.color}`,
    changes.status === undefined
      ? null
      : changes.status === 'completed'
        ? 'Mark done'
        : 'Mark not done',
    changes.addDetails === undefined ? null : blockCount(changes.addDetails.length),
  ].filter((part) => part !== null)
}

function withWhen(
  fields: Omit<ActionCardFields, 'date' | 'time'>,
  when: When | null,
): ActionCardFields {
  return when === null ? fields : { ...fields, date: when.date, time: when.time }
}

/** The time of a stored event, in the clock's zone. */
function storedWhen(target: ActionCardTarget, clock: ActionCardClock): When | null {
  return whenOf(
    target.startAt?.toISOString() ?? null,
    target.endAt?.toISOString() ?? null,
    target.allDay,
    clock,
  )
}

/** The card's words for a delete: the event as it is now. */
export function deleteCardView(target: ActionCardTarget, clock: ActionCardClock): ActionCardFields {
  return withWhen({ action: `Delete ${target.title}` }, storedWhen(target, clock))
}

/**
 * The card's words for an update: the event as Confirm would leave it, then
 * what changed. `changes` must already have passed `invalidChange`.
 */
export function updateCardView(
  target: ActionCardTarget,
  changes: ActionCardChanges,
  clock: ActionCardClock,
): ActionCardFields {
  const before = whenText(storedWhen(target, clock))
  const result = merged(target, changes)
  const after = whenOf(result.startAt, result.endAt, result.allDay, clock)
  const moved = whenText(after) === before ? null : `Was ${before}`
  const parts = [moved, ...changeParts(changes)].filter((part) => part !== null)
  const onlyTime = Object.entries(changes).every(
    ([key, value]) => value === undefined || TIME_KEYS.has(key),
  )
  const action = `${onlyTime ? 'Move' : 'Change'} ${target.title}`
  const fields = parts.length === 0 ? { action } : { action, detail: parts.join(PART_SEPARATOR) }
  return withWhen(fields, after)
}
