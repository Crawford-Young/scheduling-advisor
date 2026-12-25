import { describe, expect, it } from 'vitest'
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core'
import { eventTemplates } from '@/db/schema'

// #368: a template saved from an all-day event stays all-day. The flag is its
// own column, so a timed template of any length is never read as all-day.
const config = getTableConfig(eventTemplates)

function column(name: string) {
  const col = config.columns.find((c) => c.name === name)
  if (!col) throw new Error(`no column ${name}`)
  return col
}

describe('event_templates table', () => {
  it('keeps the all-day flag as a boolean, not null, false by default', () => {
    const allDay = column('all_day')
    expect(allDay.getSQLType()).toBe('boolean')
    expect(allDay.notNull).toBe(true)
    expect(allDay.default).toBe(false)
  })

  it('keeps the gear a template needs as a list, not null, empty by default', () => {
    const needs = column('needs')
    expect(needs.getSQLType()).toBe('jsonb')
    expect(needs.notNull).toBe(true)
    expect(needs.default).toEqual([])
  })

  it('checks that the needs are a list', () => {
    const check = config.checks.find((c) => c.name === 'event_templates_needs_array')
    expect(new PgDialect().sqlToQuery(check!.value).sql).toBe(
      `jsonb_typeof("event_templates"."needs") = 'array'`,
    )
  })
})
