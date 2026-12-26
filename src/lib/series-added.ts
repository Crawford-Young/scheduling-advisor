import { z } from 'zod'
import { bulkEventIdsSchema } from '@/lib/schemas/event-bulk'

// "Add to series…" (cybond-specs#46, docs/agents/series-and-habits.md): one-off
// events listed under a series and still edited as one-offs. Pure and shared
// by the Events page and the server, so what the page offers is what the
// server takes.

export const addToSeriesSchema = z.strictObject({
  seriesId: z.uuid(),
  eventIds: bulkEventIdsSchema,
})
export const undoAddToSeriesSchema = z.strictObject({ mergeId: z.uuid() })
export const takeOutOfSeriesSchema = z.strictObject({ eventId: z.uuid() })

/** The events added to a series, as its delete question tells them. */
export interface AddedAtDeleteCount {
  readonly count: number
  /** How many "Delete the added events too" takes: upcoming, not done, not fixed and with no check-in. */
  readonly deletable: number
  /** The titles of the others, which stay whatever is chosen. */
  readonly kept: readonly string[]
}

export const NONE_ADDED: AddedAtDeleteCount = { count: 0, deletable: 0, kept: [] }

const NAMED_KEPT = 3

/** "You added 2 events to this series.", for its delete question. */
export function addedCountLine(count: number): string {
  return `You added ${count === 1 ? '1 event' : `${count} events`} to this series.`
}

/** "“Race day” and “Swim meet” stay either way.": the added events a delete keeps; null for none. */
export function addedKeptLine(kept: readonly string[]): string | null {
  if (kept.length === 0) return null
  const named = kept.slice(0, NAMED_KEPT).map((title) => `“${title}”`)
  const left = kept.length - named.length
  const parts = left > 0 ? [...named, `${left} more`] : named
  const last = parts.at(-1)!
  if (parts.length === 1) return `${last} stays either way.`
  return `${parts.slice(0, -1).join(', ')} and ${last} stay either way.`
}

/** What decides whether an event can be added to a series. */
export interface AddCandidate {
  readonly title: string
  readonly startAt: Date | null
  readonly status: 'pending' | 'completed'
  /** One of a series, or already added to one. */
  readonly inSeries: boolean
  readonly checkedIn: boolean
  readonly linked: boolean
}

/** Why `event` can't be added to a series at `now`, as one sentence; null when it can. */
export function addRefusalOf(event: AddCandidate, now: Date): string | null {
  const name = `“${event.title}”`
  if (event.inSeries) return `${name} is already in a series.`
  if (event.linked) return `${name} comes from Google Calendar, so it can't be added to a series.`
  if (event.status === 'completed') return `${name} is already done.`
  if (event.startAt === null) return `${name} has no date yet. Give it one first.`
  if (event.startAt <= now) return `${name} has already started.`
  if (event.checkedIn) return `${name} already has a check-in.`
  return null
}
