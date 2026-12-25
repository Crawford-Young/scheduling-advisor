import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'
import { events } from '@/db/schema'
import * as generation from '@/lib/series-generation'
import { zoneClock } from './zone-clock'

vi.mock('@/lib/series-generation', { spy: true })

const NOW = new Date('2027-01-05T09:30:00.000Z')

function query(statement: SQL): { readonly text: string; readonly params: readonly unknown[] } {
  const { sql: text, params } = new PgDialect().sqlToQuery(statement)
  return { text, params }
}

/** The offsets and the bounds a clock of `zone` sends. */
function sent(zone: string): { readonly seconds: string; readonly bounds: string[] } {
  const [seconds, bounds] = query(zoneClock(zone, NOW)(events.startAt)).params as string[]
  return { seconds: seconds!, bounds: bounds!.slice(1, -1).split(',') }
}

describe('zoneClock', () => {
  it('reads a start on the wall clock of the zone, with two array params and no zone name', () => {
    const { text, params } = query(zoneClock('America/New_York', NOW)(events.startAt))

    expect(text).toBe(
      `(("events"."start_at" at time zone 'UTC') + ($1::int[])[width_bucket("events"."start_at", $2::timestamptz[])] * interval '1 second')`,
    )
    expect(params).toHaveLength(2)
    expect(params.join()).not.toContain('New_York')
  })

  it('reads any SQL value too', () => {
    const { text } = query(zoneClock('UTC', NOW)(sql`planned.at`))

    expect(text).toContain("((planned.at at time zone 'UTC')")
    expect(text).toContain('width_bucket(planned.at, ')
  })

  it('names each change of a zone with daylight saving, the first bound open', () => {
    const { seconds, bounds } = sent('America/New_York')
    const offsets = seconds.slice(1, -1).split(',')

    expect(bounds[0]).toBe('-infinity')
    expect(bounds).not.toContain('infinity')
    expect(offsets).toHaveLength(bounds.length)
    const spring = bounds.indexOf('2027-03-14T07:00:00.000Z')
    expect(offsets.slice(spring - 1, spring + 1)).toEqual(['-18000', '-14400'])
    const autumn = bounds.indexOf('2027-11-07T06:00:00.000Z')
    expect(offsets.slice(autumn - 1, autumn + 1)).toEqual(['-14400', '-18000'])
  })

  it('knows ten years back and fifty ahead', () => {
    const { bounds } = sent('America/New_York')

    expect(bounds[1]!.slice(0, 4)).toBe('2017')
    expect(bounds.at(-1)!.slice(0, 4)).toBe('2076')
  })

  it('works its offsets out once, on the first use', () => {
    vi.mocked(generation.zoneOffsets).mockClear()
    const clock = zoneClock('America/New_York', NOW)
    expect(generation.zoneOffsets).not.toHaveBeenCalled()

    clock(events.startAt)
    clock(events.endAt)

    expect(generation.zoneOffsets).toHaveBeenCalledTimes(1)
  })

  it('has one offset for a zone that never changes', () => {
    expect(sent('Asia/Tokyo')).toEqual({ seconds: '{32400}', bounds: ['-infinity'] })
  })

  it('reads a zone nobody knows as UTC', () => {
    expect(sent('Bogus/Zone')).toEqual({ seconds: '{0}', bounds: ['-infinity'] })
  })
})
