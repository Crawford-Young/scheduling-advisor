import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  dropKeepingClock,
  localDayDiff,
  shiftEventDays,
  shiftLocalDays,
  type MovedTime,
} from '@/lib/calendar-shift'

// A zone with a DST change, so a wall-clock shift differs from +24h steps.
const ZONE = 'America/New_York'
let savedTz: string | undefined

beforeEach(() => {
  savedTz = process.env.TZ
  process.env.TZ = ZONE
})
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
})

describe('shiftLocalDays', () => {
  it('keeps the local wall-clock time across a DST change', () => {
    // Sat 7 Mar 2026 09:00 EST → Mon 9 Mar 2026 09:00 EDT (47 hours later).
    const shifted = shiftLocalDays('2026-03-07T14:00:00.000Z', 2)
    expect(shifted).toBe('2026-03-09T13:00:00.000Z')
    expect(new Date(shifted).getHours()).toBe(9)
  })

  it('moves backwards with a negative count and is identity at 0', () => {
    expect(shiftLocalDays('2026-01-07T14:00:00.000Z', -2)).toBe('2026-01-05T14:00:00.000Z')
    expect(shiftLocalDays('2026-01-07T14:00:00.000Z', 0)).toBe('2026-01-07T14:00:00.000Z')
  })
})

describe('localDayDiff', () => {
  it('counts local calendar days, not 24h blocks', () => {
    const late = new Date(2026, 0, 5, 23, 30)
    const early = new Date(2026, 0, 6, 0, 15)
    expect(localDayDiff(late, early)).toBe(1)
    expect(localDayDiff(early, late)).toBe(-1)
    expect(localDayDiff(new Date(2026, 2, 7, 9), new Date(2026, 2, 9, 9))).toBe(2)
    expect(localDayDiff(early, new Date(2026, 0, 6, 22))).toBe(0)
  })
})

/** A time in 2026 on the viewer's clock, month 1-12. */
function at(month: number, day: number, hour: number, minute = 0): string {
  return new Date(2026, month - 1, day, hour, minute).toISOString()
}

describe('shiftEventDays', () => {
  it('keeps both local times, a night through the clock change too', () => {
    const night = { startAt: at(3, 6, 22), endAt: at(3, 7, 6) }
    expect(shiftEventDays(night, 1)).toEqual({ startAt: at(3, 7, 22), endAt: at(3, 8, 6) })
  })

  // New York skips 2:00-3:00 on Sun 8 Mar 2026 and repeats 1:00-2:00 on Sun 1 Nov.
  it('keeps the length when the clocks skip the start or the end there', () => {
    const skipped = { startAt: at(3, 7, 2), endAt: at(3, 7, 3) }
    expect(shiftEventDays(skipped, 1)).toEqual({ startAt: at(3, 8, 3), endAt: at(3, 8, 4) })
    const endSkipped = { startAt: at(3, 7, 1, 45), endAt: at(3, 7, 2, 15) }
    expect(shiftEventDays(endSkipped, 1)).toEqual({
      startAt: at(3, 8, 1, 45),
      endAt: at(3, 8, 3, 15),
    })
  })

  it('keeps the length of an event whose end reads before its start', () => {
    // 1:45 EDT to 1:15 EST, half an hour.
    const folded = { startAt: '2026-11-01T05:45:00.000Z', endAt: '2026-11-01T06:15:00.000Z' }
    expect(shiftEventDays(folded, 1)).toEqual({
      startAt: at(11, 2, 1, 45),
      endAt: at(11, 2, 2, 15),
    })
  })

  it('moves an all-day event from midnight to midnight', () => {
    const allDay = { startAt: at(3, 7, 0), endAt: at(3, 8, 0), allDay: true }
    expect(shiftEventDays(allDay, 1)).toEqual({ startAt: at(3, 8, 0), endAt: at(3, 9, 0) })
  })
})

type Clock = readonly [hour: number, minute: number]
type Drop = readonly [name: string, day: number, start: Clock, end: Clock]

describe('dropKeepingClock', () => {
  // Built in each test, where the zone is set.
  const event = (): MovedTime => ({ startAt: at(1, 6, 9, 10), endAt: at(1, 6, 9, 40) })

  it('keeps 9:10 when the drop reads the top of its row on another day', () => {
    const dropped = { startAt: at(1, 7, 9), endAt: at(1, 7, 9, 30) }
    expect(dropKeepingClock(event(), dropped)).toEqual({
      startAt: at(1, 7, 9, 10),
      endAt: at(1, 7, 9, 40),
    })
  })

  it('keeps the times of an event the lost minutes carried over midnight', () => {
    const early = { startAt: at(1, 6, 0, 5), endAt: at(1, 6, 1) }
    const dropped = { startAt: at(1, 7, 23, 55), endAt: at(1, 8, 0, 50) }
    expect(dropKeepingClock(early, dropped)).toEqual({
      startAt: at(1, 8, 0, 5),
      endAt: at(1, 8, 1),
    })
  })

  it('keeps the second pass of a repeated hour, let go in its own row and day', () => {
    // 1:40-2:10 EST; the drop reads 1:30 EDT, the first pass.
    const second = { startAt: '2026-11-01T06:40:00.000Z', endAt: '2026-11-01T07:10:00.000Z' }
    const dropped = { startAt: '2026-11-01T05:30:00.000Z', endAt: '2026-11-01T06:00:00.000Z' }
    expect(dropKeepingClock(second, dropped)).toEqual(second)
  })

  it.each<Drop>([
    ['a drop a row down', 7, [9, 15], [9, 45]],
    ['a drop a row up', 7, [8, 45], [9, 15]],
    ['a whole row earlier', 7, [8, 55], [9, 25]],
    ['the same time on another day', 7, [9, 10], [9, 40]],
    ['a start pulled to the top of its row', 6, [9, 0], [9, 40]],
  ])('leaves %s as it is', (_name, day, start, end) => {
    const dropped = { startAt: at(1, day, ...start), endAt: at(1, day, ...end) }
    expect(dropKeepingClock(event(), dropped)).toEqual(dropped)
  })
})
