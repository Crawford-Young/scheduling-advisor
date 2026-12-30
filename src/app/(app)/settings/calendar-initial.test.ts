import { describe, expect, it } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { calendarPrefs } from '@/db/schema'
import { calendarInitial } from './calendar-initial'

describe('calendarInitial', () => {
  it('shows the app defaults while nothing is stored', () => {
    expect(calendarInitial(null)).toEqual({
      initialWakeMinutes: 420,
      initialSleepMinutes: 1380,
      initialUse24h: false,
      initialDayOverrides: {},
      initialTtlDays: null,
      initialDefaultVisibility: 'private',
      initialShareDetailsByDefault: false,
    })
  })

  it('shows a stored row, with a 24:00 end as 23:59', () => {
    expect(
      calendarInitial({
        workingHoursStart: 480,
        workingHoursEnd: 1440,
        use24h: true,
        dayOverrides: { '1': { wake: 360, sleep: 1200 } },
        ttlDays: 7,
        defaultVisibility: 'busy',
        shareDetailsByDefault: true,
      }),
    ).toEqual({
      initialWakeMinutes: 480,
      initialSleepMinutes: 1439,
      initialUse24h: true,
      initialDayOverrides: { '1': { wake: 360, sleep: 1200 } },
      initialTtlDays: 7,
      initialDefaultVisibility: 'busy',
      initialShareDetailsByDefault: true,
    })
  })

  // A save that makes the row leaves unsent columns to their defaults, so those
  // must be what the page showed. The awake hours are sent by the action itself.
  it('reads the column defaults as what it shows for no row', () => {
    const column = Object.fromEntries(
      getTableConfig(calendarPrefs).columns.map((c) => [c.name, c.default ?? null]),
    )
    const none = calendarInitial(null)
    expect(column.use_24h).toBe(none.initialUse24h)
    expect(column.day_overrides).toBeNull()
    expect(column.ttl_days).toBe(none.initialTtlDays)
    expect(column.default_visibility).toBe(none.initialDefaultVisibility)
    expect(column.share_details_by_default).toBe(none.initialShareDetailsByDefault)
  })
})
