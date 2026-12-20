import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { lastMinuteOfDay } from './last-minute-of-day'

const ORIGINAL_TZ = process.env['TZ']

afterEach(() => {
  process.env['TZ'] = 'UTC'
})

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env['TZ']
  else process.env['TZ'] = ORIGINAL_TZ
})

describe('lastMinuteOfDay', () => {
  it('is local 23:59 on an ordinary day', () => {
    process.env['TZ'] = 'America/New_York'
    expect(lastMinuteOfDay(new Date(2026, 0, 7, 9, 30)).toISOString()).toBe(
      '2026-01-08T04:59:00.000Z',
    )
  })

  it('is 23:59 on a day with a mid-day spring-forward gap', () => {
    process.env['TZ'] = 'America/New_York'
    expect(lastMinuteOfDay(new Date(2026, 2, 8)).toISOString()).toBe('2026-03-09T03:59:00.000Z')
  })

  // Nuuk skips 23:00-24:00 on 2026-03-28 (UTC-2 to UTC-1): 23:59 does not exist.
  it('steps back to 22:59 when a gap ends the day', () => {
    process.env['TZ'] = 'America/Nuuk'
    const end = lastMinuteOfDay(new Date(2026, 2, 28))
    expect(end.toISOString()).toBe('2026-03-29T00:59:00.000Z')
    expect(end.getDate()).toBe(28)
  })

  // Santiago falls back at 24:00 on 2026-04-04 (UTC-3 to UTC-4): 23:00-23:59 happens twice.
  it('takes the later 23:59 when a fall-back overlap ends the day', () => {
    process.env['TZ'] = 'America/Santiago'
    const end = lastMinuteOfDay(new Date(2026, 3, 4, 10))
    expect(end.toISOString()).toBe('2026-04-05T03:59:00.000Z')
    expect(end.getDate()).toBe(4)
  })

  // Havana falls back at 01:00 on 2026-11-01; the day before still ends at its one 23:59.
  it('ignores a fall-back that happens after the day ends', () => {
    process.env['TZ'] = 'America/Havana'
    const end = lastMinuteOfDay(new Date(2026, 9, 31, 10))
    expect(end.getHours()).toBe(23)
    expect(end.getDate()).toBe(31)
    expect(end.getTime()).toBe(new Date(2026, 9, 31, 23, 59).getTime())
  })
})
