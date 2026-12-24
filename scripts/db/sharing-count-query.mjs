// The fixed statements scripts/db/sharing-count.mjs runs, and the lines it prints.
// No I/O and no input. "Looser" is the app's own rule (`loosensSharing` in
// src/lib/sharing-strictness.ts); tests/integration/sharing-count.pg.test.ts holds this SQL to it.

/** A level's place among the levels, loosest first. */
const place = (level) =>
  `coalesce(array_position(array['public', 'friends', 'busy', 'private'], ${level}), 0)`

/** A stored list's entries: none when the value is not a list. */
const entries = (list) =>
  `jsonb_array_elements(case jsonb_typeof(${list}) when 'array' then ${list} else '[]' end)`

/**
 * Every session that is upcoming (pending, starting after now) and shares any
 * part more than its series does. A weekday with a list of its own is compared
 * with that list; the weekday is read in the series' zone, UTC when it has
 * none. A detail only one of the two has is not compared.
 */
export const LOOSER_SESSIONS = `
  select e.id, e.user_id, e.fixed, e.updated_at = e.created_at as unwritten
  from events e
  join event_series s on s.id = e.series_id and s.user_id = e.user_id
  cross join lateral (
    select coalesce(
      case when s.day_variants <> '[]' then (
        select nullif(variant.entry -> 'details', 'null')
        from ${entries('s.day_variants')} with ordinality as variant (entry, place)
        where variant.entry -> 'weekday' = to_jsonb(
          extract(dow from e.start_at at time zone coalesce(s.time_zone, 'UTC'))::int)
        order by variant.place
        limit 1
      ) end,
      s.details) as details
  ) as own
  where e.status = 'pending'
    and e.start_at > now()
    and (
      ${place('e.visibility')} < ${place('s.visibility')}
      or (e.location_visible and not s.location_visible)
      or (e.description_visible and not s.description_visible)
      or exists (
        select 1
        from ${entries('e.details')} as shown (block)
        join ${entries('own.details')} as kept (block)
          on kept.block -> 'id' = shown.block -> 'id'
        where jsonb_typeof(shown.block -> 'id') = 'string'
          and shown.block -> 'shared' = 'true'
          and kept.block -> 'shared' is distinct from 'true'
      )
    )`

/**
 * One batch, in order: the time limit, for this transaction only; a check that
 * ends the transaction (division by zero) unless it is read-only; the counts.
 */
export const STATEMENTS = [
  `select set_config('statement_timeout', '30s', true)`,
  `select 1 / (current_setting('transaction_read_only') = 'on')::int as read_only`,
  `with looser as materialized (${LOOSER_SESSIONS})
  select
    count(*) filter (where not fixed)::int as "loose",
    count(*) filter (where fixed)::int as "looseFixed",
    count(*) filter (where not fixed and unwritten)::int as "looseUnwritten",
    count(*) filter (where not fixed and exists (
      select 1 from google_event_links l
      where l.event_id = looser.id and l.user_id = looser.user_id))::int as "looseLinked",
    count(distinct user_id)::int as "people",
    (select count(*) from (
      select 1 from accounts where provider = 'google'
      group by user_id having count(*) > 1) as many)::int as "manyGoogleSignIns"
  from looser`,
]

const LABELS = [
  ['loose', '1. Upcoming sessions shared more openly than their series, not fixed'],
  ['looseFixed', '2. Upcoming sessions shared more openly than their series, fixed'],
  ['looseUnwritten', '3. Of 1, never written since they were created'],
  ['looseLinked', '4. Of 1, linked to Google'],
  ['people', '5. People with any of 1 or 2'],
  ['manyGoogleSignIns', '6. People with more than one Google sign-in'],
]

/** The smallest count above 0 that is shown as it is. */
const SMALLEST_SHOWN = 5

/**
 * @param {unknown} count
 * @returns {string}
 */
export function shownCount(count) {
  if (!Number.isInteger(count) || count < 0) throw new Error('not a count')
  return count > 0 && count < SMALLEST_SHOWN ? `under ${SMALLEST_SHOWN}` : String(count)
}

/**
 * @param {Readonly<Record<string, unknown>>} row
 * @returns {string[]}
 */
export function countLines(row) {
  return LABELS.map(([key, label]) => `${label}: ${shownCount(row[key])}`)
}
