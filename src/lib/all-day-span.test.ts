import { describe, expect, it } from 'vitest'
import { allDaySpanIn, startShownIn } from './all-day-span'
import { wallClockToUtc, zonedWallClock } from './series-generation'

/** Wall clock in `zone`, as a calendar there reads it. */
function wall(zone: string, date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  const at = zonedWallClock(zone, date)
  return `${at.year}-${two(at.month + 1)}-${two(at.day)} ${two(at.hour)}:${two(at.minute)}`
}

function spanIn(zone: string, start: string, end: string): readonly string[] {
  const span = allDaySpanIn(zone, new Date(start), new Date(end))
  return [wall(zone, span.start), wall(zone, span.end)]
}

// 14 January, all day, made in London.
const LONDON_DAY = ['2026-01-14T00:00:00Z', '2026-01-14T23:59:00Z'] as const

describe('allDaySpanIn', () => {
  it.each(['Europe/London', 'Europe/Paris', 'Asia/Tokyo', 'America/New_York', 'Asia/Kolkata'])(
    'gives one day made in London as that one day in %s',
    (zone) => {
      expect(spanIn(zone, ...LONDON_DAY)).toEqual(['2026-01-14 00:00', '2026-01-14 23:59'])
    },
  )

  it('keeps the number of days', () => {
    expect(spanIn('Europe/Paris', '2026-01-14T00:00:00Z', '2026-01-16T23:59:00Z')).toEqual([
      '2026-01-14 00:00',
      '2026-01-16 23:59',
    ])
  })

  it('keeps one day when it is 23 or 25 hours long where it was made', () => {
    // London changes its clocks on 29 March and 25 October; Reykjavik never does.
    expect(spanIn('Atlantic/Reykjavik', '2026-03-29T00:00:00Z', '2026-03-29T22:59:00Z')).toEqual([
      '2026-03-29 00:00',
      '2026-03-29 23:59',
    ])
    expect(spanIn('Atlantic/Reykjavik', '2026-10-24T23:00:00Z', '2026-10-25T23:59:00Z')).toEqual([
      '2026-10-25 00:00',
      '2026-10-25 23:59',
    ])
  })

  it('covers a day that is 23 or 25 hours long here from its first minute to its last', () => {
    expect(spanIn('Europe/London', '2026-03-28T23:00:00Z', '2026-03-29T22:59:00Z')).toEqual([
      '2026-03-29 00:00',
      '2026-03-29 23:59',
    ])
    expect(spanIn('Europe/London', '2026-10-25T00:00:00Z', '2026-10-25T23:59:00Z')).toEqual([
      '2026-10-25 00:00',
      '2026-10-25 23:59',
    ])
  })

  it('starts at the first minute of a day whose midnight the clocks skip', () => {
    // Santiago goes from 23:59 on 5 September to 01:00 on 6 September.
    expect(spanIn('America/Santiago', '2026-09-06T00:00:00Z', '2026-09-06T23:59:00Z')).toEqual([
      '2026-09-06 01:00',
      '2026-09-06 23:59',
    ])
  })

  it('counts an end at the next midnight, or none at all, as one day', () => {
    for (const end of ['2026-01-15T00:00:00Z', '2026-01-14T00:00:00Z']) {
      expect(spanIn('America/New_York', '2026-01-14T00:00:00Z', end)).toEqual([
        '2026-01-14 00:00',
        '2026-01-14 23:59',
      ])
    }
  })

  it.each([
    ['Asia/Tokyo', 'America/New_York'],
    ['America/New_York', 'Asia/Tokyo'],
    ['America/Los_Angeles', 'Asia/Kolkata'],
    ['Pacific/Auckland', 'Europe/London'],
    ['America/Los_Angeles', 'Asia/Tokyo'],
    ['Pacific/Kiritimati', 'Pacific/Kiritimati'],
    ['Pacific/Pago_Pago', 'Pacific/Pago_Pago'],
  ])(
    'keeps the day of an event made in %s, more than twelve hours away or at home, in %s',
    (made, here) => {
      const start = wallClockToUtc(made, 2026, 0, 14, 0, 0, 0, 0)
      const end = wallClockToUtc(made, 2026, 0, 14, 23, 59, 0, 0)
      expect(spanIn(here, start.toISOString(), end.toISOString())).toEqual([
        '2026-01-14 00:00',
        '2026-01-14 23:59',
      ])
    },
  )

  it.each([
    ['15:00 to 16:00', '2026-01-14T15:00:00Z', '2026-01-14T16:00:00Z', '2026-01-14'],
    ['22:00 to 02:00', '2026-01-14T22:00:00Z', '2026-01-15T02:00:00Z', '2026-01-14'],
    [
      'Wednesday 09:00 to Friday 17:00',
      '2026-01-14T09:00:00Z',
      '2026-01-16T17:00:00Z',
      '2026-01-16',
    ],
  ])('starts a row that holds clock times, %s, on its own day', (_, start, end, lastDay) => {
    expect(spanIn('Europe/London', start, end)).toEqual(['2026-01-14 00:00', `${lastDay} 23:59`])
  })

  it("gives a clock-time row one day here, the one its start is on, in another zone's evening", () => {
    // 14:30 to 15:30 in London is 23:30 to 00:30 in Tokyo.
    expect(spanIn('Asia/Tokyo', '2026-01-14T14:30:00Z', '2026-01-14T15:30:00Z')).toEqual([
      '2026-01-14 00:00',
      '2026-01-14 23:59',
    ])
  })

  it('gives the day it was made on in every zone, all year', () => {
    const zones = [
      'UTC',
      'Europe/London',
      'America/New_York',
      'America/Santiago',
      'America/Havana',
      'America/St_Johns',
      'Asia/Kathmandu',
      'Africa/Cairo',
      'Australia/Lord_Howe',
      'Pacific/Chatham',
      'Asia/Tokyo',
      'Australia/Sydney',
      'America/Los_Angeles',
      'Pacific/Honolulu',
    ]
    // Every clock time once: working them out inside the loops is what takes the time.
    const lengths = [1, 3]
    const days = Array.from({ length: 365 + Math.max(...lengths) }, (_, k) => k)
    const timesOf = (hour: number, minute: number): Map<string, Date[]> =>
      new Map(
        zones.map((zone) => [
          zone,
          days.map((k) => wallClockToUtc(zone, 2026, 0, 1 + k, hour, minute, 0, 0)),
        ]),
      )
    const midnights = timesOf(0, 0)
    const lastMinutes = timesOf(23, 59)
    const wrong: string[] = []
    for (const here of zones) {
      for (const made of zones) {
        for (let k = 0; k < 365; k += 1) {
          for (const length of lengths) {
            const drawn = midnights.get(here)!
            const span = allDaySpanIn(
              here,
              midnights.get(made)![k]!,
              lastMinutes.get(made)![k + length - 1]!,
            )
            if (
              span.start.getTime() !== drawn[k]!.getTime() ||
              span.end.getTime() !== drawn[k + length]!.getTime() - 60_000
            )
              wrong.push(`${made} to ${here}, day ${k}, length ${length}`)
          }
        }
      }
    }
    expect(wrong).toEqual([])
  }, 30_000)
})

describe('startShownIn', () => {
  // January 5 in New York, whose midnight is still January 4 in Chicago.
  const startAt = new Date('2027-01-05T05:00:00Z')
  const endAt = new Date('2027-01-06T04:59:00Z')

  it('is the first of its own days for an all-day event', () => {
    const start = startShownIn('America/Chicago', { startAt, endAt, allDay: true })
    expect(wall('America/Chicago', start)).toBe('2027-01-05 00:00')
  })

  it('takes one with no end as one day', () => {
    const start = startShownIn('America/Chicago', { startAt, endAt: null, allDay: true })
    expect(wall('America/Chicago', start)).toBe('2027-01-05 00:00')
  })

  it('is the stored start for one with clock times', () => {
    expect(startShownIn('America/Chicago', { startAt, endAt, allDay: false })).toBe(startAt)
  })
})
