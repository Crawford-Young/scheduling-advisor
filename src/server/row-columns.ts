import { getTableColumns } from 'drizzle-orm'
import { events, eventSeries } from '@/db/schema'

// The whole rows that may leave the server: a page, an action's answer, the API,
// MCP or Cy. The marks of an imported session, and the deleted days of its
// series, stay behind (cybond-specs#90, docs/agents/google-import.md). A read of
// the bare table is only for rows that stay here: tests/unit/import-marks.test.ts
// lists those.

const omitted = <Row extends object, Key extends keyof Row>(
  row: Row,
  ...keys: readonly Key[]
): Omit<Row, Key> =>
  Object.fromEntries(
    Object.entries(row).filter(([key]) => !(keys as readonly PropertyKey[]).includes(key)),
  ) as Omit<Row, Key>

type Without<Row, Key extends keyof Row> = Omit<Row, Key> & { readonly [K in Key]?: never }

/** An event as it may leave the server: a row of the bare table does not fit. */
export type EventRow = Without<(typeof events)['$inferSelect'], 'importKeys' | 'importDay'>
/** A series as it may leave the server: a row of the bare table does not fit. */
export type SeriesRow = Without<(typeof eventSeries)['$inferSelect'], 'importFrom' | 'importSkips'>

export const EVENT_ROW_COLUMNS = omitted(getTableColumns(events), 'importKeys', 'importDay')
export const SERIES_ROW_COLUMNS = omitted(getTableColumns(eventSeries), 'importFrom', 'importSkips')
