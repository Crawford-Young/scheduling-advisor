// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { events } from '@/db/schema'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'

// The reminder re-arm CASE as the SQL that reaches Postgres (#526). Three
// writes build it; the text and params must stay as they were inline.
const dialect = new PgDialect()

describe('rearmedReminderSentAt', () => {
  it('clears the stamp when the lead time is distinct from the new value', () => {
    const query = dialect.sqlToQuery(rearmedReminderSentAt(events.remindMinutesBefore, 15))

    expect(query.sql).toBe(
      'case when "events"."remind_minutes_before" is distinct from $1 then null else "events"."reminder_sent_at" end',
    )
    expect(query.params).toEqual([15])
  })

  it('binds a null lead as a param, since IS DISTINCT FROM compares null', () => {
    const query = dialect.sqlToQuery(rearmedReminderSentAt(events.remindMinutesBefore, null))

    expect(query.params).toEqual([null])
  })

  it('compares a start against a SQL value without binding it', () => {
    const moveStart = sql`${sql.identifier('moves')}.${sql.identifier('move_start')}`
    const query = dialect.sqlToQuery(rearmedReminderSentAt(events.startAt, moveStart))

    expect(query.sql).toBe(
      'case when "events"."start_at" is distinct from "moves"."move_start" then null else "events"."reminder_sent_at" end',
    )
    expect(query.params).toEqual([])
  })
})
