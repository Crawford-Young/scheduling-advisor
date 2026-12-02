import { describe, it, expect } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { checkIns, eventSeries, events } from '@/db/schema'

// A check-in must outlive its event: TTL and manual deletes null the link
// instead of cascading, so the weekly check-in measure survives.
const config = getTableConfig(checkIns)

function column(name: string) {
  const col = config.columns.find((c) => c.name === name)
  if (!col) throw new Error(`no column ${name}`)
  return col
}

function foreignKeyOn(columnName: string) {
  const fk = config.foreignKeys.find((f) =>
    f.reference().columns.some((c) => c.name === columnName),
  )
  if (!fk) throw new Error(`no foreign key on ${columnName}`)
  return fk
}

describe('check_ins table', () => {
  it('has a nullable, still-unique event_id', () => {
    const eventId = column('event_id')
    expect(eventId.notNull).toBe(false)
    expect(eventId.isUnique).toBe(true)
  })

  it('nulls event_id when its event is deleted', () => {
    const fk = foreignKeyOn('event_id')
    expect(fk.onDelete).toBe('set null')
    expect(getTableConfig(fk.reference().foreignTable).name).toBe(getTableConfig(events).name)
  })

  it('has a nullable series_id uuid', () => {
    const seriesId = column('series_id')
    expect(seriesId.notNull).toBe(false)
    expect(seriesId.getSQLType()).toBe('uuid')
  })

  it('nulls series_id when its series is deleted', () => {
    const fk = foreignKeyOn('series_id')
    expect(fk.onDelete).toBe('set null')
    expect(getTableConfig(fk.reference().foreignTable).name).toBe(getTableConfig(eventSeries).name)
  })

  it('records the occurrence time, so the weekly measure survives an event delete', () => {
    const occurredAt = column('occurred_at')
    expect(occurredAt.notNull).toBe(true)
    expect(occurredAt.getSQLType()).toBe('timestamp with time zone')
  })

  it('indexes the weekly measure by user and occurrence time', () => {
    const index = config.indexes.find((i) => i.config.name === 'check_ins_user_id_occurred_at_idx')
    expect(index?.config.columns.map((c) => ('name' in c ? c.name : ''))).toEqual([
      'user_id',
      'occurred_at',
    ])
  })

  it('stores created_at and updated_at as timestamptz', () => {
    expect(column('created_at').getSQLType()).toBe('timestamp with time zone')
    expect(column('updated_at').getSQLType()).toBe('timestamp with time zone')
  })

  it('still cascades on user delete', () => {
    expect(foreignKeyOn('user_id').onDelete).toBe('cascade')
  })
})
