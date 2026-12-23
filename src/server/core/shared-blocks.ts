import { sql, type Column, type SQL } from 'drizzle-orm'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

// The Shared flags of a list of detail blocks, worked out in SQL so they are
// read from the row as the statement writes it. A PLAIN module like the rest of
// the core (docs/agents/mcp-core.md), never 'use server': it builds SQL and
// reads nothing. `block` is one block of the list `withBlocksUnshared` walks.

/** Whether `block` is one of those `blockIds` names. */
export function isOneOf(blockIds: readonly string[]): SQL {
  return sql`${JSON.stringify(blockIds)}::jsonb @> jsonb_build_array(block -> 'id')`
}

/**
 * The blocks of `list` (jsonb) in their order, `shared` off on each `block` that
 * `unshared` holds for, and on where `shared` does.
 */
export function withBlocksUnshared(list: Column | SQL, unshared: SQL, shared?: SQL): SQL {
  const on =
    shared === undefined ? sql`` : sql` when ${shared} then block || '{"shared": true}'::jsonb`
  return sql`(select jsonb_agg(case when ${unshared} then block || '{"shared": false}'::jsonb${on} else block end order by place) from jsonb_array_elements(${list}) with ordinality as listed(block, place))`
}

/** The blocks of `list` (jsonb) in their order, `shared` on on each `block` that `shared` holds for. */
export function withBlocksShared(list: Column | SQL, shared: SQL): SQL {
  return withBlocksUnshared(list, sql`false`, shared)
}

/** `list` (jsonb) without the plan of its exercise block: what a session's check-in may step in it. */
export function withoutPlans(list: Column | SQL): SQL {
  return sql`coalesce((select jsonb_agg(block - 'plan' order by place) from jsonb_array_elements(${list}) with ordinality as listed(block, place)), '[]'::jsonb)`
}

/** The blocks of `sent` as jsonb. */
export function blocksSql(sent: readonly DetailBlock[]): SQL {
  return sql`${JSON.stringify(sent)}::jsonb`
}

/**
 * The blocks of `sent` whose Shared the save did not change, so they keep the
 * stored one (`keepStoredShared`). None for a save that names nothing at all.
 */
export function keptBlockIds(
  sent: readonly DetailBlock[],
  changedIds: readonly string[] | undefined,
): string[] {
  if (changedIds === undefined) return []
  return sent.map(({ id }) => id).filter((id) => !changedIds.includes(id))
}

/**
 * `keepStoredShared` in SQL: `list` with the Shared that `stored`, a row's own
 * blocks, has on each of `keptIds` it holds. One of `offIds` it holds unshared
 * goes off too. A stored block with no `shared` key is not shared either
 * (`sharedSchema`). An empty `list` comes back null, so send none here.
 */
export function withStoredShared(
  list: SQL,
  stored: Column | SQL,
  keptIds: readonly string[],
  offIds: readonly string[] = [],
): SQL {
  const has = sql`${stored} @> jsonb_build_array(jsonb_build_object('id', block -> 'id'))`
  const shares = sql`${stored} @> jsonb_build_array(jsonb_build_object('id', block -> 'id', 'shared', true))`
  return withBlocksUnshared(
    list,
    sql`${isOneOf([...offIds, ...keptIds])} and ${has} and not ${shares}`,
    keptIds.length === 0 ? undefined : sql`${isOneOf(keptIds)} and ${shares}`,
  )
}
