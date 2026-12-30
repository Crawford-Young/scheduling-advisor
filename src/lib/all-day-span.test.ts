import { afterEach, describe, expect, it } from 'vitest'
import { allDaySpanHere } from './all-day-span'

const RUNTIME_ZONE = process.env.TZ
afterEach(() => {
  if (RUNTIME_ZONE === undefined) delete process.env.TZ
  else process.env.TZ = RUNTIME_ZONE
})

/** Local wall clock, as the calendar reads it. */
function wall(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`
}

function spanIn(zone: string, start: string, end: string): readonly string[] {
  process.env.TZ = zone
  const span = allDaySpanHere(new Date(start), new Date(end))
  return [wall(span.start), wall(span.end)]
}

// 14 January, all day, made in London.
const LONDON_DAY = ['2026-01-14T00:00:00Z', '2026-01-14T23:59:00Z'] as const

describe('allDaySpanHere', () => {
  it.each(['Europe/London', 'Europe/Paris', 'Asia/Tokyo', 'America/New_York', 'Asia/Kolkata'])(
    'draws one day made in London as that one day in %s',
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

  it('counts an end at the next midnight, or none at all, as one day', () => {
    expect(spanIn('Europe/London', '2026-01-14T00:00:00Z', '2026-01-15T00:00:00Z')).toEqual([
      '2026-01-14 00:00',
      '2026-01-14 23:59',
    ])
    expect(spanIn('Europe/London', '2026-01-14T00:00:00Z', '2026-01-14T00:00:00Z')).toEqual([
      '2026-01-14 00:00',
      '2026-01-14 23:59',
    ])
  })

  it('draws one day, the one with more of it, more than twelve hours away', () => {
    expect(
      spanIn('Asia/Tokyo', '2026-01-14T08:00:00Z', '2026-01-15T07:59:00Z'), // Los Angeles
    ).toEqual(['2026-01-15 00:00', '2026-01-15 23:59'])
  })
})
