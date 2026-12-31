import { and, asc, eq, exists, gt, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries, seriesMerges } from '@/db/schema'
import type { AddedAtDelete } from '@/lib/schemas/series'
import { NONE_ADDED, type AddedAtDeleteCount } from '@/lib/series-added'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import { keepListedDays } from '@/server/google-import/merge-links'
import { lockPerson } from '@/server/person-lock'
import { addedTo, addRecordsOf } from '@/server/queries/added-events'
import { seriesFamilyOf } from '@/server/queries/series-family'

// A series' delete and the events added to it (cybond-specs#46,
// docs/agents/series-and-habits.md): what the delete question tells of them,
// and the batch `deleteSeriesFor` (series.ts) runs when there are any. A PLAIN
// module, never 'use server': every function takes the caller's `userId`, an
// id already derived from a verified identity, and every statement binds it.

/** What "Delete the added events too" takes of the added events: upcoming, pending, not fixed, no check-in. */
function deletable(now: Date): SQL {
  return and(
    eq(events.status, 'pending'),
    gt(events.startAt, now),
    eq(events.fixed, false),
    noCheckIn(),
  )!
}

/** The events added to `userId`'s series `seriesId`, or to one merged into it, as of `now`. */
export async function addedAtDelete(
  userId: string,
  seriesId: string,
  now: Date,
): Promise<AddedAtDeleteCount> {
  const rows = await db
    .select({
      title: events.title,
      startAt: events.startAt,
      status: events.status,
      fixed: events.fixed,
      checkedIn: sql<boolean>`${hasCheckIn()}`,
    })
    .from(events)
    .where(addedTo(seriesFamilyOf([seriesId], userId), userId))
    .orderBy(asc(events.title), asc(events.id))
  const kept = rows.filter(
    (row) =>
      row.status !== 'pending' ||
      row.fixed ||
      row.checkedIn ||
      row.startAt === null ||
      row.startAt <= now,
  )
  return {
    count: rows.length,
    deletable: rows.length - kept.length,
    kept: kept.map((row) => row.title),
  }
}

interface AddedCounted {
  readonly data: AddedAtDeleteCount
}

interface Failure {
  readonly error: string
}

export type CountAddedEventsResult = AddedCounted | Failure

/** `addedAtDelete` for the delete question: none for an id that is no series of `userId`'s. */
export async function addedAtDeleteFor(
  userId: string,
  seriesId: unknown,
): Promise<AddedAtDeleteCount> {
  const parsed = z.uuid().safeParse(seriesId)
  if (!parsed.success) return NONE_ADDED
  return addedAtDelete(userId, parsed.data, new Date())
}

interface DeleteWithAdded {
  /** The series row, on the conditions its delete holds. */
  readonly series: SQL
  /** The upcoming occurrences that go first; null keeps them all. */
  readonly occurrences: SQL | null
  readonly added: AddedAtDelete
}

export interface DeletedWithAdded {
  readonly upcomingRemoved: { id: string }[]
  readonly addedRemoved: number
  readonly removed: { id: string }[]
}

/**
 * Deletes `userId`'s series `seriesId` and, told to, the events added to it
 * that `deletable` names. The others stay as loose one-offs: their records go
 * with the series, those under a series merged into it too. One a merge took from
 * a Google series keeps that series' day by a link (`keepListedDays`). ONE `db.batch`,
 * with the locks `deleteSeriesFor` takes; every statement holds on `series`,
 * so a series that cannot be deleted loses nothing.
 */
export async function deleteWithAdded(
  userId: string,
  seriesId: string,
  now: Date,
  { series, occurrences, added }: DeleteWithAdded,
): Promise<DeletedWithAdded> {
  const goes = exists(db.select({ id: eventSeries.id }).from(eventSeries).where(series))
  const family = seriesFamilyOf([seriesId], userId)
  const none = sql`false`
  const [, locked, upcomingRemoved, addedRemoved, , , removed] = await db.batch([
    lockPerson(userId),
    db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
      .for('update'),
    db
      .delete(events)
      .where(occurrences ?? none)
      .returning({ id: events.id }),
    db
      .delete(events)
      .where(added === 'delete' ? and(addedTo(family, userId), deletable(now), goes) : none)
      .returning({ id: events.id }),
    keepListedDays(userId, sql`(${addedTo(family, userId)} and ${goes})`),
    db.delete(seriesMerges).where(and(addRecordsOf(family, userId), goes)),
    db.delete(eventSeries).where(series).returning({ id: eventSeries.id }),
  ])
  return {
    upcomingRemoved: locked.length > 0 ? upcomingRemoved : [],
    addedRemoved: addedRemoved.length,
    removed,
  }
}
