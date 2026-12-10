import { sql, type SQL } from 'drizzle-orm'
import { eventSeries } from '@/db/schema'

/**
 * The `updated_at` every series row write stores (#473), computed by
 * Postgres: its clock, in UTC as the column holds it, and never less than one
 * millisecond past the stamp the row already has. The sweep's guard (#386)
 * compares `updated_at` to the millisecond, so two writes in one millisecond,
 * or one in the millisecond after a stamp a step ahead (the revert's, #456),
 * would otherwise look like no write at all. One millisecond on any stamp
 * moves its millisecond on, so every write is one the guard sees, even two in
 * one transaction, where `now()` stands still. A sweep's mark-only claim
 * stamps nothing (#529).
 */
export const SERIES_STAMP: SQL<Date> = sql<Date>`greatest(now() at time zone 'utc', ${eventSeries.updatedAt} + interval '1 millisecond')`
