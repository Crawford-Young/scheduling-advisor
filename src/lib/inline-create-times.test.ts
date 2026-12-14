import { describe, it, expect } from 'vitest'
import { inlineCreateTimes } from '@/lib/inline-create-times'

// Local wall-clock instants, so every case holds in any host time zone.
function local(y: number, m: number, d: number, h = 0, min = 0): string {
  return new Date(y, m - 1, d, h, min).toISOString()
}

describe('inlineCreateTimes', () => {
  it('passes a timed slot through as instants', () => {
    expect(
      inlineCreateTimes({
        start: '2026-01-05T09:00:00',
        end: '2026-01-05T10:30:00',
        allDay: false,
      }),
    ).toEqual({ startAt: local(2026, 1, 5, 9), endAt: local(2026, 1, 5, 10, 30) })
  })

  it('treats a payload with no allDay flag as timed', () => {
    expect(inlineCreateTimes({ start: '2026-01-05T23:00:00', end: '2026-01-06T01:00:00' })).toEqual(
      { startAt: local(2026, 1, 5, 23), endAt: local(2026, 1, 6, 1) },
    )
  })

  // The grid sends an all-day day as [local 00:00, next local 00:00); the app
  // stores the day's own 00:00–23:59, as EventFormDialog and the Google import do.
  it("stores an all-day day as its local 00:00–23:59, not the next day's midnight", () => {
    expect(
      inlineCreateTimes({ start: '2026-01-05T00:00:00', end: '2026-01-06T00:00:00', allDay: true }),
    ).toEqual({ startAt: local(2026, 1, 5), endAt: local(2026, 1, 5, 23, 59) })
  })

  it('ends a two-day all-day range at 23:59 of its last day', () => {
    expect(
      inlineCreateTimes({ start: '2026-01-05T00:00:00', end: '2026-01-07T00:00:00', allDay: true }),
    ).toEqual({ startAt: local(2026, 1, 5), endAt: local(2026, 1, 6, 23, 59) })
  })
})
