// The fixed statements scripts/db/session-sharing-count.mjs runs, and the lines it
// prints. No I/O and no input.

/** A level's place among the levels, loosest first. */
const place = (level) => `array_position(array['public', 'friends', 'busy', 'private'], ${level})`

/** A stored list's entries: none when the value is not a list. */
const entries = (list) =>
  `jsonb_array_elements(case jsonb_typeof(${list}) when 'array' then ${list} else '[]' end)`

/**
 * Every session that is upcoming (pending, starting after now), belongs to a
 * series with a Google series link, and shares any part less than that series
 * does: its level, its location, its description or a detail. A weekday and time
 * with a detail list of its own is compared with that list; the weekday is read
 * from the session's start now, in the series' zone, UTC when it has none. A
 * detail only one of the two has is not compared. A session has one link at most
 * (event_id is unique).
 *
 * `sort` is by the session's own Google link: `ordinary` has none; `extraDate`
 * is an added date (etag 'rdate', `RDATE_ETAG`) or a single instance; `deselected`
 * is an override whose calendar was deselected in the picker (`DESELECTED_ETAG`
 * replaces the etag until a sync writes a new one, so an added date can't be told
 * from the rest; a disconnect keeps the etag); `textOnly` is an override at its
 * original time; `moved` is an override at another time, by the calendar or by a
 * move of the session or its series here.
 * `at_default` is what the import stores: private, with nothing shared.
 */
const SESSIONS = `
  select e.user_id, e.series_id,
    case
      when l.id is null then 'ordinary'
      when l.kind <> 'override' or l.etag = 'rdate' then 'extraDate'
      when l.etag = 'deselected' then 'deselected'
      when l.original_start_at = e.start_at then 'textOnly'
      else 'moved'
    end as sort,
    e.visibility = 'private' and not e.location_visible and not e.description_visible
      and not exists (
        select 1 from ${entries('e.details')} as shown (block)
        where shown.block -> 'shared' = 'true'
      ) as at_default
  from events e
  join event_series s on s.id = e.series_id and s.user_id = e.user_id
  left join google_event_links l on l.event_id = e.id and l.user_id = e.user_id
  cross join lateral (
    select coalesce(
      case when s.day_variants <> '[]' then (
        select nullif(variant.entry -> 'details', 'null')
        from ${entries('s.day_variants')} as variant (entry)
        where variant.entry -> 'weekday' = to_jsonb(
            extract(dow from e.start_at at time zone coalesce(s.time_zone, 'UTC'))::int)
          and coalesce(variant.entry -> 'slot', '0') = to_jsonb(e.series_slot::int)
        limit 1
      ) end,
      s.details) as details
  ) as own
  where e.status = 'pending'
    and e.start_at > now()
    and exists (
      select 1 from google_event_links m
      where m.series_id = s.id and m.user_id = s.user_id and m.kind = 'series'
    )
    and (
      ${place('e.visibility')} > ${place('s.visibility')}
      or (s.location_visible and not e.location_visible)
      or (s.description_visible and not e.description_visible)
      or exists (
        select 1
        from ${entries('own.details')} as kept (block)
        join ${entries('e.details')} as shown (block)
          on shown.block -> 'id' = kept.block -> 'id'
        where jsonb_typeof(kept.block -> 'id') = 'string'
          and kept.block -> 'shared' = 'true'
          and shown.block -> 'shared' is distinct from 'true'
      )
    )`

/** The groups, in the order printed: a column name's start, and its label. */
const GROUPS = [
  ['ordinary', 'No Google entry of their own'],
  ['extraDate', 'Extra date or single instance'],
  ['deselected', 'Own Google entry, its calendar deselected at some time'],
  ['textOnly', 'Own Google entry at the original time'],
  ['moved', 'Own Google entry at another time'],
].flatMap(([sort, label]) => [
  {
    key: `${sort}Default`,
    label: `${label}, at the import default`,
    filter: `sort = '${sort}' and at_default`,
  },
  {
    key: `${sort}Other`,
    label: `${label}, not at the import default`,
    filter: `sort = '${sort}' and not at_default`,
  },
])

const COLUMNS = GROUPS.map(
  ({ key, filter }) => `count(*) filter (where ${filter})::int as "${key}Sessions",
    count(distinct series_id) filter (where ${filter})::int as "${key}Series"`,
).join(',\n    ')

/**
 * One batch, in order: the time limit, for this transaction only; a check that
 * ends the transaction (division by zero) unless it is read-only; the counts.
 */
export const STATEMENTS = [
  `select set_config('statement_timeout', '30s', true)`,
  `select 1 / (current_setting('transaction_read_only') = 'on')::int as read_only`,
  `with sessions as (${SESSIONS})
  select
    ${COLUMNS},
    count(distinct user_id)::int as "people"
  from sessions`,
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
  return [
    'Upcoming sessions of Google-linked series that share less than their series.',
    ...GROUPS.map(
      ({ key, label }, index) =>
        `${index + 1}. ${label}: sessions ${shownCount(row[`${key}Sessions`])}, series ${shownCount(row[`${key}Series`])}`,
    ),
    `${GROUPS.length + 1}. People with any of 1 to ${GROUPS.length}: ${shownCount(row.people)}`,
  ]
}
