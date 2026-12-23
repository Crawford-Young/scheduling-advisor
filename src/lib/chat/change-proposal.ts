import type { JSONValue } from 'ai'
import { z } from 'zod'
import {
  CONFIRMED_SIGNAL_PREFIX,
  actionCardSummary,
  singleLine,
  type ActionCardFields,
} from '@/lib/chat/card-signal'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

// cybond-specs#60: Cy's proposeChanges, the compact way to move and delete
// many events in one call. Each change still becomes a proposeAction card,
// confirmed the same way. A move names where each event starts, never a shift,
// so proposing it again once it was made finds it already done instead of
// moving it twice; and a move a confirmed card in this chat already made is
// left out whatever time the model sends, so a relative shift ("an hour
// earlier") sent again on "continue" never moves an event twice. Pure: no
// database, no server imports.

/** The most refs one call may name: well above a week of events. */
export const MAX_PROPOSED_CHANGES = 100

/**
 * One event the call names: its ref, and the title the model expects it to
 * have, checked as proposeAction checks its target (cybond-specs#51).
 */
export interface NamedEvent {
  readonly ref: string
  readonly title: string
}

/** What the model sends: the events to delete, and the events to start at each time. */
export interface ChangeProposalInput {
  readonly delete?: readonly NamedEvent[]
  readonly move?: ReadonlyArray<{ readonly to: string; readonly refs: readonly NamedEvent[] }>
}

/** One card: the proposeAction card's own fields. */
export interface ProposedChangeCard extends ActionCardFields {
  readonly entityType: 'event'
  readonly entityId: string
  readonly operation: 'update' | 'delete'
  readonly changes?: { readonly startAt: string; readonly endAt?: string }
  readonly version: string
}

/**
 * Why a ref drew no card: a fixed event, a change already made, a ref that
 * names no event of the caller's, an event whose title is not the one named, a
 * second change to an event that already drew a card, a change the write would
 * refuse. On a Retry of a cut-off reply, a delete that names no event is `gone`
 * instead of `unknown`: the first try may have deleted it. A move of an event
 * that a confirmed card already moved, to a time it is not at, is `moved`
 * instead of `done`.
 */
export type LeftOutReason =
  'fixed' | 'done' | 'moved' | 'gone' | 'unknown' | 'mismatch' | 'conflict' | 'invalid'

/** The refs left out, by reason; `gone` and `moved` are there only when they hold one. */
export interface LeftOutRefs extends Readonly<
  Record<Exclude<LeftOutReason, 'gone' | 'moved'>, readonly string[]>
> {
  readonly gone?: readonly string[]
  readonly moved?: readonly string[]
}

/** What one call drew, the lines on what it left out, and the refs left out, by reason. */
export interface ChangeProposal {
  readonly cards: readonly ProposedChangeCard[]
  readonly notes: readonly string[]
  readonly leftOut: LeftOutRefs
}

/** How many refs a call names, its deletes and moves together. */
export function proposedRefCount(input: ChangeProposalInput): number {
  const moved = (input.move ?? []).reduce((sum, { refs }) => sum + refs.length, 0)
  return (input.delete ?? []).length + moved
}

/** `HH:mm`, or `YYYY-MM-DD HH:mm`. */
const MOVE_TARGET = /^(?:(\d{4})-(\d{2})-(\d{2}) )?(\d{2}):(\d{2})$/
/** The first year a move may name: a four-digit year. */
const FIRST_YEAR = 1000
const LAST_HOUR = 23
const LAST_MINUTE = 59

/** A move's new start and, when the event has an end, its new end, as ISO instants. */
export interface MovedTimes {
  readonly startAt: string
  readonly endAt?: string
}

/**
 * Where a move puts an event that starts at `startAt`: it starts at `to`, on
 * its own day in `timeZone` when `to` names no day, and keeps its length.
 * Null when `to` names no real day and time.
 */
export function movedTimes(
  to: string,
  startAt: Date,
  endAt: Date | null,
  timeZone: string,
): MovedTimes | null {
  const match = MOVE_TARGET.exec(to)
  if (match === null) return null
  const [, y, mo, d, h, mi] = match
  const hour = Number(h)
  const minute = Number(mi)
  if (hour > LAST_HOUR || minute > LAST_MINUTE) return null
  const own = zonedWallClock(timeZone, startAt)
  const year = y === undefined ? own.year : Number(y)
  const month = mo === undefined ? own.month : Number(mo) - 1
  const day = d === undefined ? own.day : Number(d)
  if (year < FIRST_YEAR) return null
  const named = new Date(Date.UTC(year, month, day))
  if (named.getUTCMonth() !== month || named.getUTCDate() !== day) return null
  const start = wallClockToUtc(timeZone, year, month, day, hour, minute, 0, 0)
  if (endAt === null) return { startAt: start.toISOString() }
  const end = new Date(start.getTime() + endAt.getTime() - startAt.getTime())
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}

const NOTE_WORDS: Readonly<Record<Exclude<LeftOutReason, 'fixed'>, readonly [string, string]>> = {
  done: ['change already made', 'changes already made'],
  moved: [
    'event a confirmed card already moved is at another time than the one named',
    'events a confirmed card already moved are at another time than the one named',
  ],
  gone: [
    'event to remove is not on the calendar and may already be deleted',
    'events to remove are not on the calendar and may already be deleted',
  ],
  unknown: ['event not found', 'events not found'],
  mismatch: ['event not matching its title', 'events not matching their titles'],
  conflict: ['conflicting change', 'conflicting changes'],
  invalid: ['change that cannot be made', 'changes that cannot be made'],
}

/** The line a card list shows for the refs it left out for one reason. */
export function leftOutNote(reason: Exclude<LeftOutReason, 'fixed'>, count: number): string {
  const [one, many] = NOTE_WORDS[reason]
  return `${count} ${count === 1 ? one : many}, left out.`
}

const SUMMARY_PART_SEPARATOR = ' · '
const CLIPPED_MARK = '…'
/** Starts each later line of a "Confirm all" record. */
const NEXT_CONFIRMED_LINE = `\n${CONFIRMED_SIGNAL_PREFIX}`
/** How a card's detail opens when Confirm changed the event's time (`updateCardView`). */
const MOVED_DETAIL = 'Was '

/**
 * Every card summary the [CONFIRMED] records among `userTexts` name, in order:
 * one per line, so a "Confirm all" row gives each of its cards. A record row
 * opens with the prefix, as a card builds it; a row that does not is typed
 * words, so a [CONFIRMED] line inside it names nothing.
 */
export function confirmedSummaries(userTexts: readonly string[]): string[] {
  return userTexts
    .filter((text) => text.startsWith(CONFIRMED_SIGNAL_PREFIX))
    .flatMap((text) => text.slice(CONFIRMED_SIGNAL_PREFIX.length).split(NEXT_CONFIRMED_LINE))
    .filter((summary) => summary !== '')
}

/** The event as it is now, in a card's words. */
export interface EventAsShown {
  readonly title: string
  readonly date?: string
  readonly time?: string
}

/** Whether `summary` starts with `opening`, read up to where a clipped summary was cut. */
function opensWith(summary: string, opening: string): boolean {
  if (summary.startsWith(opening)) return true
  if (!summary.endsWith(CLIPPED_MARK)) return false
  return opening.startsWith(summary.slice(0, -CLIPPED_MARK.length))
}

/** The summary a card names `event` by, as it is now, after `verb`, on one line. */
function cardHead(verb: string, event: EventAsShown): string {
  const action = `${verb} ${singleLine(event.title)}`
  return actionCardSummary({ action, date: event.date, time: event.time })
}

/**
 * Whether a confirmed card moved the event to where it is now: its summary
 * opens with the event's title, day and time as they stand. A Move card always
 * changed the time; a Change card did only when its detail opens with `Was`
 * (a location, description or status change left the time alone). A change
 * the event has since lost (moved again in the app) no longer counts. A
 * summary clipped before it shows whether the time changed counts, so an
 * event is never moved twice.
 */
export function hasConfirmedChange(event: EventAsShown, confirmed: readonly string[]): boolean {
  const move = cardHead('Move', event)
  const openings = [
    `${move}${SUMMARY_PART_SEPARATOR}`,
    `${cardHead('Change', event)}${SUMMARY_PART_SEPARATOR}${MOVED_DETAIL}`,
  ]
  return confirmed.some(
    (summary) => summary === move || openings.some((opening) => opensWith(summary, opening)),
  )
}

const drawnCardsSchema = z.object({
  cards: z.array(
    z.object({
      action: z.string(),
      date: z.string().optional(),
      time: z.string().optional(),
      detail: z.string().optional(),
    }),
  ),
})

/** Each card's summary, in order, as a single action card's reads; none for an error. */
export function changeProposalSummaries(output: unknown): string[] {
  const parsed = drawnCardsSchema.safeParse(output)
  return parsed.success ? parsed.data.cards.map(actionCardSummary) : []
}

/**
 * What the model is told: how many cards it drew and the refs left out, by
 * reason. The cards themselves (ids, versions, words) are for the browser.
 */
export function changeProposalForModel(output: unknown): JSONValue {
  const parsed = z
    .object({
      cards: z.array(z.unknown()),
      leftOut: z.record(z.string(), z.array(z.string())),
    })
    .safeParse(output)
  if (!parsed.success) return output as JSONValue
  const leftOut = Object.entries(parsed.data.leftOut).filter(([, refs]) => refs.length > 0)
  return {
    proposed: parsed.data.cards.length,
    ...(leftOut.length > 0 && { leftOut: Object.fromEntries(leftOut) }),
  }
}
