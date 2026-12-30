import { sql, type Column, type SQL } from 'drizzle-orm'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { BASE_SLOT, type DayVariant } from '@/lib/schemas/series-variants'
import { STEPPED_DOSE_FIELDS } from '@/lib/session-progression'

// The Shared flags of a list of detail blocks, worked out in SQL so they are
// read from the row as the statement writes it. A PLAIN module like the rest of
// the core (docs/agents/mcp-core.md), never 'use server': it builds SQL and
// reads nothing. `block` is one block of the list `withBlocksUnshared` walks.

/** Whether `block` is one of those `blockIds`, a jsonb list, names. */
export function isOneOfSql(blockIds: SQL): SQL {
  return sql`${blockIds} @> jsonb_build_array(block -> 'id')`
}

/** Whether `block` is one of those `blockIds` names. */
export function isOneOf(blockIds: readonly string[]): SQL {
  return isOneOfSql(sql`${JSON.stringify(blockIds)}::jsonb`)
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

// Each of these changes the jsonb value `part.value`, one level at a time: the
// value at a key, or every entry of a list, is `part.value` to the `change`
// inside. A value of another type than the one asked for stays as it is, so a
// stored list that does not read is compared as it stands and never an error.

/** `change` made to `value`. */
function changedPart(value: Column | SQL, change: SQL): SQL {
  return sql`(select ${change} from (select ${value} as value) as part)`
}

function atKey(key: string, change: SQL): SQL {
  const at = sql.raw(key)
  return sql`case when part.value -> '${at}' is null then part.value else jsonb_set(part.value, '{${at}}', ${changedPart(sql`part.value -> '${at}'`, change)}) end`
}

function inEach(change: SQL): SQL {
  return sql`case when jsonb_typeof(part.value) = 'array' then (select coalesce(jsonb_agg(${change} order by part.place), '[]'::jsonb) from jsonb_array_elements(part.value) with ordinality as part(value, place)) else part.value end`
}

/** A dose without the value a step changes. */
function steppedDose(): SQL {
  const byKind = Object.entries(STEPPED_DOSE_FIELDS).map(
    ([kind, field]) => `when '${kind}' then part.value - '${field}'`,
  )
  return sql`case part.value ->> 'kind' ${sql.raw(byKind.join(' '))} else part.value end`
}

/** A plan's item without that value, and without its `edited` mark: a step drops it. */
function steppedItem(): SQL {
  return sql`case when jsonb_typeof(part.value) = 'object' then (${atKey('dose', steppedDose())}) - 'edited' else part.value end`
}

function steppedBlocks(): SQL {
  return inEach(atKey('plan', atKey('routes', inEach(atKey('items', inEach(steppedItem()))))))
}

/**
 * `list` (jsonb) without the dose values a check-in steps in an exercise plan
 * (`STEPPED_DOSE_FIELDS`), to compare two reads of one list. Every other part
 * of the plan stays in it: the exercises and their order, and each one's name,
 * move, cues, picture and the rest of its dose.
 */
export function withoutSteppedDoses(list: Column | SQL): SQL {
  return changedPart(list, steppedBlocks())
}

/** A jsonb object as `withoutSteppedDoses` leaves its `details`; null for a null. */
export function withoutSteppedDetails(row: SQL): SQL {
  return changedPart(row, atKey('details', steppedBlocks()))
}

/** One time of one weekday (cybond-specs#58): slot 0 is the series' own. */
interface VariantTime {
  readonly weekday: number
  readonly slot: number
}

/** The slot of a jsonb variant: one that names none is of the series' own time. */
function slotOfVariant(variant: SQL): SQL {
  return sql`coalesce(${variant} -> 'slot', ${JSON.stringify(BASE_SLOT)}::jsonb)`
}

/** Whether the variant `part.value` is of one of `times`. */
function isVariantAt(times: readonly VariantTime[]): SQL {
  const keys = times.map(({ weekday, slot }) => ({ weekday, slot }))
  return sql`${JSON.stringify(keys)}::jsonb @> jsonb_build_array(jsonb_build_object('weekday', part.value -> 'weekday', 'slot', ${slotOfVariant(sql`part.value`)}))`
}

/**
 * `variants` (jsonb), a series' day variants, each one of `times` with its
 * own blocks as `withoutSteppedDoses` leaves them, to compare two reads of one
 * list. The variants' other fields and the other times stay whole.
 */
export function withoutSteppedVariants(variants: Column | SQL, times: readonly VariantTime[]): SQL {
  const bare = sql`case when jsonb_typeof(part.value) = 'object' then ${atKey('details', steppedBlocks())} else part.value end`
  return changedPart(
    variants,
    inEach(sql`case when ${isVariantAt(times)} then ${bare} else part.value end`),
  )
}

/** Day variants as jsonb. */
export function variantsSql(variants: readonly DayVariant[]): SQL {
  return sql`${JSON.stringify(variants)}::jsonb`
}

/**
 * `sent` with the blocks `stored`, the row's own variants, holds for each of
 * `times`: a save that leaves the blocks of one alone writes them as the row has
 * them, never the ones it read. `stored` must hold blocks for each of them.
 */
export function withStoredVariantDetails(
  sent: readonly DayVariant[],
  stored: Column | SQL,
  times: readonly VariantTime[],
): SQL {
  const own = sql`(select jsonb_build_object('details', kept.own -> 'details') from jsonb_array_elements(${stored}) as kept(own) where kept.own -> 'weekday' = part.value -> 'weekday' and ${slotOfVariant(sql`kept.own`)} = ${slotOfVariant(sql`part.value`)})`
  return changedPart(
    variantsSql(sent),
    inEach(sql`case when ${isVariantAt(times)} then part.value || ${own} else part.value end`),
  )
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

/** The list in `column` (jsonb) is still `read`, a value as stored or SQL NULL. */
export function detailsStill(column: Column | SQL, read: unknown): SQL {
  const stored = read === null ? null : JSON.stringify(read)
  return sql`${column} is not distinct from ${stored}::jsonb`
}
