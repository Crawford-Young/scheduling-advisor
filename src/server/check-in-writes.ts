import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'

// What every write of a check-in sends with it, in one `db.batch`: a lock on
// the event's series, then the check-in with the series read there. A day save
// of several events also locks the events, in between and in its status update
// (docs/agents/sessions-and-check-ins.md). A plain server-only module, never
// 'use server' and never client-reachable: it takes the caller's `userId`, so
// it must only be called with an id already derived from a verified identity.
// tests/unit/server-core-boundary.test.ts enforces the boundary.

/**
 * Locks the series that hold `userId`'s events `eventIds` now. The first
 * statement of a check-in's batch.
 *
 * The series comes first because Undo and a series delete take the series,
 * then its events. A check-in's foreign keys alone lock the event, then the
 * series, so each side could wait on the other. `key share` waits for those
 * two only: a merge, a progression and an import sync go on beside it.
 *
 * One case is left: when an event moves to another series while this waits, the
 * insert takes that new series after the event.
 */
export function lockSeriesOfEvents(userId: string, eventIds: readonly string[]): BatchItem<'pg'> {
  const holding = db
    .select({ seriesId: events.seriesId })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...eventIds])))
  return db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), inArray(eventSeries.id, holding)))
    .for('key share')
}

/** `userId`'s events among `eventIds` by id: the order a bulk write locks them in. */
function inIdOrder(userId: string, eventIds: readonly string[]) {
  return db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...eventIds])))
    .orderBy(events.id)
}

/**
 * Locks `userId`'s events `eventIds` in id order, between the series and an
 * upsert of several check-ins. The upsert alone locks the check-ins that are
 * already there first, and its new rows' events at its end. A bulk delete locks
 * the events, then their check-ins, so each could wait on the other. `key share`
 * is the lock those foreign keys take. A save of one check-in needs none: it
 * locks either the check-in that is there or the event of a new one, never both.
 */
export function lockEvents(userId: string, eventIds: readonly string[]): BatchItem<'pg'> {
  return inIdOrder(userId, eventIds).for('key share')
}

/**
 * The ids of `userId`'s events among `eventIds`, each row locked in id order.
 * For the WHERE of an UPDATE of their status: that UPDATE alone locks rows as
 * its scan meets them, so it and a write that keeps the order could each wait
 * on the other. Those are a bulk move, edit and delete (`everyRowWritable`,
 * src/server/event-moves.ts), the day save and Undo. The other writes of
 * several events set no order (docs/agents/sessions-and-check-ins.md). `no key
 * update` is the lock the UPDATE takes itself.
 */
export function lockedInOrder(userId: string, eventIds: readonly string[]): SQLWrapper {
  return inIdOrder(userId, eventIds).for('no key update')
}

/**
 * The series of `userId`'s event as the statement it sits in finds it: null
 * for a one-off. After `lockSeriesOfEvents` it sees what the wait let commit,
 * so a check-in never names a series an Undo has just deleted.
 */
export function currentSeriesId(userId: string, eventId: string): SQL<string | null> {
  return sql<
    string | null
  >`(select ${events.seriesId} from ${events} where ${and(eq(events.userId, userId), eq(events.id, eventId))})`
}
