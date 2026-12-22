import type { JSONValue } from 'ai'
import { z } from 'zod'
import { actionCardSummary, type ActionCardFields } from '@/lib/chat/card-signal'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'

// cybond-specs#60: Cy's proposeChanges, the compact way to move and delete
// many events in one call. Each change still becomes a proposeAction card,
// confirmed the same way. A move names where each event starts, never a shift,
// so proposing it again once it was made finds it already done instead of
// moving it twice. Pure: no database, no server imports.

/** The most refs one call may name: well above a week of events. */
export const MAX_PROPOSED_CHANGES = 100

/** What the model sends: the refs to delete, and the refs to start at each time. */
export interface ChangeProposalInput {
  readonly delete?: readonly string[]
  readonly move?: ReadonlyArray<{ readonly to: string; readonly refs: readonly string[] }>
}

/** One card: the proposeAction card's own fields. */
export interface ProposedChangeCard extends ActionCardFields {
  readonly entityType: 'event'
  readonly entityId: string
  readonly operation: 'update' | 'delete'
  readonly changes?: { readonly startAt: string; readonly endAt?: string }
  readonly version: string
}

/** Why a ref drew no card. */
export type LeftOutReason = 'fixed' | 'done' | 'unknown' | 'invalid'

/** What one call drew, the lines on what it left out, and the refs left out, by reason. */
export interface ChangeProposal {
  readonly cards: readonly ProposedChangeCard[]
  readonly notes: readonly string[]
  readonly leftOut: Readonly<Record<LeftOutReason, readonly string[]>>
}

/** How many refs a call names, its deletes and moves together. */
export function proposedRefCount(input: ChangeProposalInput): number {
  const moved = (input.move ?? []).reduce((sum, { refs }) => sum + refs.length, 0)
  return (input.delete ?? []).length + moved
}

/** `HH:mm`, or `YYYY-MM-DD HH:mm`. */
const MOVE_TARGET = /^(?:(\d{4})-(\d{2})-(\d{2}) )?(\d{2}):(\d{2})$/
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
  const named = new Date(Date.UTC(year, month, day))
  if (named.getUTCMonth() !== month || named.getUTCDate() !== day) return null
  const start = wallClockToUtc(timeZone, year, month, day, hour, minute, 0, 0)
  if (endAt === null) return { startAt: start.toISOString() }
  const end = new Date(start.getTime() + endAt.getTime() - startAt.getTime())
  return { startAt: start.toISOString(), endAt: end.toISOString() }
}

const NOTE_WORDS: Readonly<Record<Exclude<LeftOutReason, 'fixed'>, readonly [string, string]>> = {
  done: ['change already made', 'changes already made'],
  unknown: ['event not found', 'events not found'],
  invalid: ['change that cannot be made', 'changes that cannot be made'],
}

/** The line a card list shows for the refs it left out for one reason. */
export function leftOutNote(reason: Exclude<LeftOutReason, 'fixed'>, count: number): string {
  const [one, many] = NOTE_WORDS[reason]
  return `${count} ${count === 1 ? one : many}, left out.`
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
