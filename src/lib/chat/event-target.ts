import { ALL_DAY_LABEL, contextClock, formatContextStart } from '@/lib/chat/context-format'

/**
 * Cy's target check for updateEvent and deleteEvent (cybond-specs#51). Pure:
 * no database, no auth. A repeating event lists in the context block as lines
 * that differ only by id and date, so a model can copy the wrong id. The tools
 * therefore carry the event as the user identified it, before the change, and
 * the stored row the id points at must match it or nothing is written.
 *
 * The rule: the title matches ignoring case, Unicode normal form (NFC), outer
 * spaces and runs of spaces;
 * the start matches the stored start formatted exactly as the context line
 * shows it in the user's zone (`formatContextStart`): `YYYY-MM-DD HH:mm` for a
 * timed event (a `T` separator is accepted), `YYYY-MM-DD all day` or the bare
 * day for an all-day event, and `null` only for an event with no start. A
 * timed event needs its time: a day alone could be either of two runs that day.
 */

/** What the model says the target is: the event as the user named it. */
export interface EventTargetExpectation {
  readonly expectedTitle: string
  readonly expectedStart: string | null
}

/** The stored fields the check reads, from the caller's own row. */
export interface StoredEventTarget {
  readonly title: string
  readonly startAt: Date | null
  readonly allDay: boolean
}

const DATE_THEN_T = /^(\d{4}-\d{2}-\d{2})t/

function normalized(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Whether a stored title is the one the model named, by the rule above. */
export function titleMatches(storedTitle: string, expectedTitle: string): boolean {
  return normalized(storedTitle) === normalized(expectedTitle)
}

function normalizedStart(text: string): string {
  return normalized(text).replace(DATE_THEN_T, '$1 ')
}

/** Every form of the stored start that names it: the context line's, plus the bare day when all-day. */
function acceptedStarts(stored: StoredEventTarget, timeZone: string): readonly string[] {
  if (stored.startAt === null) return []
  const clock = contextClock(stored.startAt, timeZone)
  const label = formatContextStart(stored.startAt, stored.allDay, clock)
  return stored.allDay ? [label, clock.formatDate(stored.startAt)] : [label]
}

/** Whether the stored start is the one the model named, by the rule above. */
export function startMatches(
  stored: StoredEventTarget,
  expectedStart: string | null,
  timeZone: string,
): boolean {
  if (expectedStart === null) return stored.startAt === null
  return acceptedStarts(stored, timeZone).includes(normalizedStart(expectedStart))
}

/** The stored event in words: its title, day and time in the user's zone. */
function describeStored(stored: StoredEventTarget, timeZone: string): string {
  const title = `"${stored.title}"`
  if (stored.startAt === null) return `${title} with no date`
  const clock = contextClock(stored.startAt, timeZone)
  const day = clock.formatDate(stored.startAt)
  return stored.allDay
    ? `${title} on ${day}, ${ALL_DAY_LABEL}`
    : `${title} on ${day} at ${clock.formatTime(stored.startAt)}`
}

/**
 * Null when the stored row is the event the model named; otherwise the
 * refusal, naming the event the id really is so Cy can tell the user.
 */
export function targetMismatch(
  stored: StoredEventTarget,
  expected: EventTargetExpectation,
  timeZone: string,
): string | null {
  const sameTitle = titleMatches(stored.title, expected.expectedTitle)
  if (sameTitle && startMatches(stored, expected.expectedStart, timeZone)) return null
  const named = `"${expected.expectedTitle.trim()}", ${expected.expectedStart?.trim() ?? 'no date'}`
  return `That id is ${describeStored(stored, timeZone)}, not the event you named (${named}). Nothing was changed. Tell the user which event this id is and ask which one they mean; retry with this id only after the user confirms this event, never silently, or with the id of the event they name instead.`
}
