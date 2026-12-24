// Plain module — deliberately NO 'use server' directive: every function here
// takes a caller-supplied `userId`, so it must never be a client-callable
// endpoint. Import-only, from create paths that already derived the id from a
// verified identity (src/server/core/events.ts, src/server/core/series.ts,
// src/server/actions/chat-mutations.ts).
//
// The calendar's Duplicate sends the source event's id (`duplicateOf`). The
// sharing the client sends is what it saw when the page loaded, so each field
// of the copy is capped at the source's CURRENT one: the stricter level, and a
// switch on only when both have it on. The source is read by id AND the
// caller's userId, so another user's event is never read, and it caps the copy
// as a missing source does: private with both switches off. The cap only
// ever tightens.
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import type { Visibility } from '@/lib/schemas/visibility'
import {
  resolveSharingFor,
  type ResolvedSharing,
  type SharingInput,
} from '@/server/sharing-defaults'

/** Loosest first: a level's place is its strictness. */
const LOOSEST_FIRST: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/** What caps a copy whose source is unknown, gone or not the caller's: nothing shared. */
export const SHARES_NOTHING: ResolvedSharing = {
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
}

/** A Duplicate's source: an event id, null for an unknown one, undefined for no duplicate. */
type DuplicateSource = string | null | undefined

/** A create that may be a Duplicate: the sharing it asks for, and its source. */
interface DuplicateCreate {
  readonly sharing: ResolvedSharing
  readonly duplicateOf?: DuplicateSource
}

function stricterOf(a: Visibility, b: Visibility): Visibility {
  return LOOSEST_FIRST.indexOf(a) >= LOOSEST_FIRST.indexOf(b) ? a : b
}

/** `wanted`, made stricter wherever `cap` is: never looser than either. */
export function capSharing(wanted: ResolvedSharing, cap: ResolvedSharing): ResolvedSharing {
  return {
    visibility: stricterOf(wanted.visibility, cap.visibility),
    locationVisible: wanted.locationVisible && cap.locationVisible,
    descriptionVisible: wanted.descriptionVisible && cap.descriptionVisible,
  }
}

/** The current sharing of each of the caller's own events in `ids`, in one read. */
async function sourceSharings(
  userId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, ResolvedSharing>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .select({
      id: events.id,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
    })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
  return new Map(rows.map(({ id, ...sharing }) => [id, sharing]))
}

function sourceIds(sources: readonly DuplicateSource[]): string[] {
  return [...new Set(sources.filter((source) => typeof source === 'string'))]
}

function capAt(
  sources: ReadonlyMap<string, ResolvedSharing>,
  { sharing, duplicateOf }: DuplicateCreate,
): ResolvedSharing {
  if (duplicateOf === undefined) return sharing
  const source = duplicateOf === null ? undefined : sources.get(duplicateOf)
  return capSharing(sharing, source ?? SHARES_NOTHING)
}

/** Each create with its sharing capped at its source's current sharing (one read for all). */
export async function capAtSources<T extends DuplicateCreate>(
  userId: string,
  creates: readonly T[],
): Promise<T[]> {
  const sources = await sourceSharings(
    userId,
    sourceIds(creates.map((create) => create.duplicateOf)),
  )
  return creates.map((create) => ({ ...create, sharing: capAt(sources, create) }))
}

/**
 * One create's sharing: omitted fields from the caller's defaults
 * (`resolveSharingFor`), then, for a Duplicate, capped at its source.
 */
export async function createSharingFor(
  userId: string,
  input: SharingInput & { readonly duplicateOf?: DuplicateSource },
): Promise<ResolvedSharing> {
  const sharing = await resolveSharingFor(userId, input)
  if (input.duplicateOf === undefined) return sharing
  const sources = await sourceSharings(userId, sourceIds([input.duplicateOf]))
  return capAt(sources, { sharing, duplicateOf: input.duplicateOf })
}
