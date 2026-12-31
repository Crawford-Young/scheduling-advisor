// What a person fills in to make or change an event, what is wrong with it, and what is sent.

import {
  allDayOn,
  DEFAULT_LENGTH_MINUTES,
  timedAt,
  type EventTime,
  type Slot,
  type StoredTime,
} from './event-times'
import type {
  CreateEventRequest,
  DeleteEventQuery,
  EditEventRequest,
  EventChanges,
  WriteScope,
} from './types'

// The server's limits (docs/api/api-v1.schema.json).
export const MAX_TITLE = 200
export const MAX_LOCATION = 200
export const MAX_DESCRIPTION = 2000

/** The time is what it is stored as: `movedBy`, `timedAt`, `allDayOn` and `allDayFrom` give another one. */
export interface EventDraft extends StoredTime {
  readonly title: string
  readonly location: string
  readonly description: string
  /** By name; null is the default colour. */
  readonly color: string | null
  readonly fixed: boolean
}

/** What a change needs to know of an event: one of a week will do, or one loaded on its own. */
export interface EditedEvent extends StoredTime {
  readonly title: string
  readonly location: string | null
  /** Left out by the list of events. */
  readonly description?: string | null
  readonly color: string | null
  readonly fixed: boolean
  readonly seriesId: string | null
}

export interface NewDraftOptions extends Slot {
  readonly timeZone: string
  readonly minutes?: number
  readonly allDay?: boolean
}

export function newDraft({
  day,
  minute,
  timeZone,
  minutes = DEFAULT_LENGTH_MINUTES,
  allDay = false,
}: NewDraftOptions): EventDraft {
  const time: EventTime = allDay
    ? allDayOn(day, day, timeZone)
    : timedAt({ day, minute }, timeZone, minutes)
  return { title: '', ...time, location: '', description: '', color: null, fixed: false }
}

export function draftOf(event: EditedEvent): EventDraft {
  const { title, startAt, endAt, allDay, location, description, color, fixed } = event
  return {
    title,
    startAt,
    endAt,
    allDay,
    location: location ?? '',
    description: description ?? '',
    color,
    fixed,
  }
}

/** Text as the server keeps it: without the spaces around it, and nothing instead of empty. */
function kept(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

export const sameInstant = (one: string | null, other: string | null): boolean =>
  one === other || (one !== null && other !== null && Date.parse(one) === Date.parse(other))

/** Only the fields the draft changes, or null when it changes none. */
export function changesOf(event: EditedEvent, draft: EventDraft): EventChanges | null {
  const { title, startAt, endAt, allDay, color, fixed } = draft
  const location = kept(draft.location)
  const description = kept(draft.description)
  const changes: EventChanges = {
    ...(title !== event.title && { title }),
    ...(startAt !== null && !sameInstant(startAt, event.startAt) && { startAt }),
    ...(endAt !== null && !sameInstant(endAt, event.endAt) && { endAt }),
    ...(allDay !== event.allDay && { allDay }),
    ...(location !== kept(event.location) && { location }),
    ...(description !== kept(event.description) && { description }),
    ...(color !== event.color && { color }),
    ...(fixed !== event.fixed && { fixed }),
  }
  return Object.keys(changes).length === 0 ? null : changes
}

/**
 * The draft of an event that is another one by now: what the person changed of the event they saw,
 * laid over the event as it is. A time is one thing: with any part of it changed, it is theirs.
 */
export function rebased(seen: EditedEvent, now: EditedEvent, draft: EventDraft): EventDraft {
  const changes = changesOf(seen, draft) ?? {}
  const { startAt, endAt, allDay } = draft
  const isTimed = 'startAt' in changes || 'endAt' in changes || 'allDay' in changes
  return {
    ...draftOf(now),
    ...(isTimed && { startAt, endAt, allDay }),
    // As typed, with the spaces still at the end of it.
    ...('title' in changes && { title: draft.title }),
    ...('location' in changes && { location: draft.location }),
    ...('description' in changes && { description: draft.description }),
    ...('color' in changes && { color: draft.color }),
    ...('fixed' in changes && { fixed: draft.fixed }),
  }
}

export type DraftProblem =
  | 'title_blank'
  | 'title_too_long'
  | 'location_too_long'
  | 'description_too_long'
  | 'text_unstorable'
  | 'time_missing'
  | 'end_not_after_start'

const PROBLEM_TEXTS: Readonly<Record<DraftProblem, string>> = {
  title_blank: 'Give the event a title.',
  title_too_long: `The title can have ${MAX_TITLE} characters at most.`,
  location_too_long: `The location can have ${MAX_LOCATION} characters at most.`,
  description_too_long: `The description can have ${MAX_DESCRIPTION} characters at most.`,
  text_unstorable: "Some of the text has a character that can't be saved. Please remove it.",
  time_missing: 'Choose a start and an end.',
  end_not_after_start: 'The end must be after the start.',
}

export function problemText(problem: DraftProblem): string {
  return PROBLEM_TEXTS[problem]
}

/** The server stores neither U+0000 nor half of a surrogate pair. */
const isUnstorable = (text: string): boolean =>
  text.includes('\u0000') || /[\uD800-\uDFFF]/u.test(text)

/**
 * Why the draft can't be saved. With the event it changes, only what changed counts: an older
 * event may hold what a new one can't.
 */
export function draftProblems(draft: EventDraft, event?: EditedEvent): readonly DraftProblem[] {
  const { title, startAt, endAt, allDay } = draft
  const isNew = (field: 'title' | 'location' | 'description'): boolean =>
    event === undefined || draft[field] !== (event[field] ?? '')
  const isTooLong = (field: 'location' | 'description', most: number): boolean =>
    isNew(field) && draft[field].trim().length > most
  const hasNewTime =
    event === undefined ||
    !sameInstant(startAt, event.startAt) ||
    !sameInstant(endAt, event.endAt) ||
    allDay !== event.allDay

  const problems: DraftProblem[] = []
  if (isNew('title')) {
    if (title.trim() === '') problems.push('title_blank')
    if (title.length > MAX_TITLE) problems.push('title_too_long')
  }
  if (isTooLong('location', MAX_LOCATION)) problems.push('location_too_long')
  if (isTooLong('description', MAX_DESCRIPTION)) problems.push('description_too_long')
  const texts = ['title', 'location', 'description'] as const
  if (texts.some((field) => isNew(field) && isUnstorable(draft[field]))) {
    problems.push('text_unstorable')
  }
  if (hasNewTime) {
    if (startAt === null || endAt === null) problems.push('time_missing')
    else if (Date.parse(endAt) <= Date.parse(startAt)) problems.push('end_not_after_start')
  }
  return problems
}

/** Null while the draft has problems. The same `id` goes with every try of one form. */
export function createRequest(id: string, draft: EventDraft): CreateEventRequest | null {
  const { title, startAt, endAt, allDay, color, fixed } = draft
  if (startAt === null || endAt === null || draftProblems(draft).length > 0) return null
  const location = kept(draft.location)
  const description = kept(draft.description)
  return { id, title, startAt, endAt, allDay, location, description, color, fixed }
}

export interface WriteOptions {
  /** `series` is "All in series". */
  readonly scope: WriteScope['scope']
  /** The person said yes to changing or deleting what is fixed. */
  readonly allowFixed?: boolean
}

function scopeOf({ seriesId }: EditedEvent, scope: WriteScope['scope']): WriteScope {
  return scope === 'series' && seriesId !== null
    ? { scope: 'series', seriesSeen: seriesId }
    : { scope: 'event' }
}

/** Keep it for "Try again": the same request, about the event as it was seen then. */
export function editRequest(
  event: EditedEvent,
  changes: EventChanges,
  { scope, allowFixed = false }: WriteOptions,
): EditEventRequest {
  const { startAt, endAt, allDay } = event
  return {
    ...scopeOf(event, scope),
    timeSeen: { startAt, endAt, allDay },
    ...changes,
    ...(allowFixed && { allowFixed }),
  }
}

export function deleteQuery(
  event: EditedEvent,
  { scope, allowFixed = false }: WriteOptions,
): DeleteEventQuery {
  return { ...scopeOf(event, scope), ...(allowFixed && { allowFixed: 'true' }) }
}

/**
 * Whether the person must say yes first, because the event is fixed. `changes` is null for a
 * delete. The lock of one event can be opened without asking.
 */
export function asksFirst(
  { fixed }: Pick<EditedEvent, 'fixed'>,
  changes: EventChanges | null,
  scope: WriteScope['scope'],
): boolean {
  if (!fixed) return false
  const isLockAlone =
    scope === 'event' && changes !== null && Object.keys(changes).join() === 'fixed'
  return !isLockAlone
}
