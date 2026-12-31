import { sql, type SQL } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { events } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

// Whether the person set a session's sharing themselves (`events.sharing_by_hand`,
// docs/agents/series-and-habits.md): written by the saves that name single
// sessions, read by the ones that share a whole series more, which leave such a
// session as it is. A PLAIN module of SQL and values (docs/agents/mcp-core.md).

type BlockShare = Pick<DetailBlock, 'id' | 'shared'>

/**
 * Whether an `events` row counts as set by hand. One with no mark does as soon
 * as anything changed it since it was made: what changed is not known. One
 * nothing changed still shares what it was made with.
 */
export function setByHand(): SQL<boolean> {
  return sql<boolean>`coalesce(${events.sharingByHand}, ${events.updatedAt} is distinct from ${events.createdAt})`
}

/** Whether a series' looser sharing may reach an `events` row: nobody set its own. */
export function notSetByHand(): SQL {
  return sql`not ${setByHand()}`
}

type EventSet = PgUpdateSetSource<typeof events>

/** The parts of a session's own sharing beside its blocks'. */
const PARTS = ['visibility', 'locationVisible', 'descriptionVisible'] as const

/**
 * What a save of single events that writes `set` puts in `sharing_by_hand`: true
 * where a part it writes is not the one the row has as the UPDATE finds it, or
 * where `blocksChanged` says a block's Shared is another. Any other row keeps its
 * mark, since a form can send the sharing it opened with. Nothing for a save
 * that writes no sharing.
 */
export function markedByHand(
  set: Pick<EventSet, (typeof PARTS)[number]>,
  blocksChanged = false,
): Pick<EventSet, 'sharingByHand'> {
  if (blocksChanged) return { sharingByHand: true }
  const others = PARTS.flatMap((part) =>
    set[part] === undefined ? [] : [sql`${events[part]} is distinct from ${set[part]}`],
  )
  return others.length === 0
    ? {}
    : {
        sharingByHand: sql`case when (${sql.join(others, sql` or `)}) then true else ${events.sharingByHand} end`,
      }
}

/** Whether `sent` gives a block of `stored` another Shared; one of `keptIds` keeps its own. */
export function changesBlockShares(
  sent: readonly BlockShare[],
  stored: readonly BlockShare[],
  keptIds: readonly string[],
): boolean {
  const before = new Map(stored.map(({ id, shared }) => [id, shared]))
  return sent.some(
    ({ id, shared }) => !keptIds.includes(id) && (before.get(id) ?? shared) !== shared,
  )
}
