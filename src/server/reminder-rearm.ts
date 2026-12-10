import { sql, type Column, type SQL } from 'drizzle-orm'
import { events } from '@/db/schema'

// A plain module (never 'use server'), server-only: it imports neither `@/db`
// nor env, so event-moves.ts (run against real Postgres by the e2e suite) and
// the series cores share it without new client reachability.

/**
 * The `reminder_sent_at` a write sets so a changed reminder re-arms (#526):
 * `null` on a row whose `compared` column IS DISTINCT FROM `value` (null and a
 * value differ), else the stamp it already has. SET reads the row as it was, so
 * a row already on `value` keeps its stamp. `value` is a bound param, or a SQL
 * fragment (a column of a joined VALUES list) that is not bound.
 */
export function rearmedReminderSentAt(compared: Column, value: unknown): SQL {
  return sql`case when ${compared} is distinct from ${value} then null else ${events.reminderSentAt} end`
}
