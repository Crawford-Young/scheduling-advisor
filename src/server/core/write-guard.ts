import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'
import { NOT_FOUND, READ_FAILED, type ReadResult } from '@/server/core/reads'

// What an MCP write tool reads before it changes or deletes an event
// (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN module, never
// 'use server' and never client-reachable: it takes the caller's `userId` as
// an argument, so it must only be called with an id already derived from a
// verified identity. An agent never changes or deletes a fixed event, so the
// tool asks here first and answers its refusal before anything is tried. This
// read is not the guard: an event can be fixed in the app right after it, so
// the tool also passes `unlessFixed` to the write, which carries the same
// rule in its own WHERE. tests/unit/server-core-boundary.test.ts enforces the
// boundary.

const SINGLE_ROW_LIMIT = 1

export interface WriteTarget {
  /** The series the named event belongs to, or null. */
  readonly seriesId: string | null
  /**
   * True when the write is refused for a fixed row. For one event: the event
   * is fixed. For a series: the event is, or the series row is, or any
   * occurrence of the series is, whatever its status or time.
   */
  readonly fixed: boolean
}

const targetSchema = z.strictObject({ id: z.guid(), scope: z.enum(['this', 'series']) })

/**
 * Whether changing or deleting `userId`'s event `id`, alone (`this`) or with
 * its series (`series`), would touch a fixed row. Every query binds
 * `user_id = userId`: an id that belongs to someone else answers `Not found`,
 * exactly as a missing one does. Never throws: a failure is logged by ids and
 * the error's class name only and answers `READ_FAILED`.
 */
export async function getWriteTargetFor(
  userId: string,
  input: unknown,
): Promise<ReadResult<WriteTarget>> {
  const parsed = targetSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id, scope } = parsed.data

  try {
    const [event] = await db
      .select({ seriesId: events.seriesId, fixed: events.fixed })
      .from(events)
      .where(and(eq(events.id, id), eq(events.userId, userId)))
      .limit(SINGLE_ROW_LIMIT)
    if (event === undefined) return { error: NOT_FOUND }
    const { seriesId } = event
    if (scope === 'this' || event.fixed || seriesId === null) {
      return { data: { seriesId, fixed: event.fixed } }
    }

    const [series] = await db
      .select({ fixed: eventSeries.fixed })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
      .limit(SINGLE_ROW_LIMIT)
    if (series === undefined) return { error: NOT_FOUND }
    if (series.fixed) return { data: { seriesId, fixed: true } }

    // Any occurrence, not only the upcoming pending ones a series write
    // reaches: a check-in can complete a fixed upcoming occurrence, and a rule
    // that stopped counting it would let that one call switch the rule off.
    const [fixedOccurrence] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.userId, userId), eq(events.seriesId, seriesId), eq(events.fixed, true)))
      .limit(SINGLE_ROW_LIMIT)
    return { data: { seriesId, fixed: fixedOccurrence !== undefined } }
  } catch (error) {
    logger.error(
      { userId, read: 'getWriteTargetFor', errorName: errorName(unwrapQueryError(error)) },
      'A read failed',
    )
    return { error: READ_FAILED }
  }
}
