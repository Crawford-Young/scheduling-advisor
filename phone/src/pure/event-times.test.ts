import { zonedTime } from './days'
import {
  allDayFrom,
  allDayOn,
  instantOf,
  movedBy,
  nextFreeStart,
  slotOf,
  snapped,
  timedAt,
} from './event-times'

const CHICAGO = 'America/Chicago'
const at = (instant: string | null): string => {
  const { date, hour, minute } = zonedTime(instant!, CHICAGO)
  return `${date} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}
const span = (time: { startAt: string | null; endAt: string | null }) => [
  at(time.startAt),
  at(time.endAt),
]

describe('timedAt', () => {
  it('lasts 45 minutes unless told otherwise', () => {
    const day = '2027-01-05'
    expect(timedAt({ day, minute: 600 }, CHICAGO)).toEqual({
      startAt: '2027-01-05T16:00:00.000Z',
      endAt: '2027-01-05T16:45:00.000Z',
      allDay: false,
    })
    expect(span(timedAt({ day, minute: 1425 }, CHICAGO, 30))).toEqual([
      '2027-01-05 23:45',
      '2027-01-06 00:15',
    ])
  })

  it('ends after it starts when the clocks skip the start', () => {
    expect(span(timedAt({ day: '2027-03-14', minute: 150 }, CHICAGO))).toEqual([
      '2027-03-14 03:30',
      '2027-03-14 04:15',
    ])
  })
})

describe('allDayOn', () => {
  it.each([
    ['a day', '2027-01-05', '2027-01-05T06:00:00.000Z', '2027-01-06T05:59:00.000Z'],
    ['a day of 23 hours', '2027-03-14', '2027-03-14T06:00:00.000Z', '2027-03-15T04:59:00.000Z'],
    ['a day of 25 hours', '2027-11-07', '2027-11-07T05:00:00.000Z', '2027-11-08T05:59:00.000Z'],
  ])('goes from midnight to 23:59 on %s', (_, day, startAt, endAt) => {
    expect(allDayOn(day, day, CHICAGO)).toEqual({ startAt, endAt, allDay: true })
  })

  it('can take several days', () => {
    expect(span(allDayOn('2027-03-13', '2027-03-15', CHICAGO))).toEqual([
      '2027-03-13 00:00',
      '2027-03-15 23:59',
    ])
  })
})

describe('movedBy', () => {
  const lunch = timedAt({ day: '2027-01-05', minute: 720 }, CHICAGO, 90)

  it('keeps the length, and snaps the start to a quarter of an hour', () => {
    const moved = movedBy(lunch, { day: '2027-01-07', minute: 608 }, CHICAGO)
    expect(span(moved)).toEqual(['2027-01-07 10:15', '2027-01-07 11:45'])
    expect(moved.allDay).toBe(false)
  })

  it('keeps the length on the wall clock over a night that changes the clocks', () => {
    const night = timedAt({ day: '2027-01-05', minute: 1320 }, CHICAGO, 480)
    expect(span(movedBy(night, { day: '2027-03-13', minute: 1320 }, CHICAGO))).toEqual([
      '2027-03-13 22:00',
      '2027-03-14 06:00',
    ])
  })

  it('takes the real length when the clock went back within the event', () => {
    // 1:45 before the clocks go back to 1:15 after it.
    const time = {
      startAt: '2027-11-07T06:45:00.000Z',
      endAt: '2027-11-07T07:15:00.000Z',
      allDay: false,
    }
    expect(span(movedBy(time, { day: '2027-11-09', minute: 60 }, CHICAGO))).toEqual([
      '2027-11-09 01:00',
      '2027-11-09 01:30',
    ])
  })

  it('never ends an event when it starts', () => {
    const { startAt } = lunch
    const moment = { startAt, endAt: startAt, allDay: false }
    expect(span(movedBy(moment, { day: '2027-01-06', minute: 60 }, CHICAGO))).toEqual([
      '2027-01-06 01:00',
      '2027-01-06 01:01',
    ])
  })

  it.each([
    ['no end', { ...lunch, endAt: null }],
    ['no time', { startAt: null, endAt: null, allDay: false }],
  ])('gives an event with %s 45 minutes', (_, time) => {
    expect(span(movedBy(time, { day: '2027-01-06', minute: 60 }, CHICAGO))).toEqual([
      '2027-01-06 01:00',
      '2027-01-06 01:45',
    ])
  })

  it('moves an all-day event by days alone', () => {
    const trip = allDayOn('2027-01-05', '2027-01-07', CHICAGO)
    const moved = movedBy(trip, { day: '2027-03-13', minute: 600 }, CHICAGO)
    expect(moved).toEqual(allDayFrom(trip, '2027-03-13', CHICAGO))
  })
})

describe('allDayFrom', () => {
  it('keeps how many days the event takes', () => {
    const trip = allDayOn('2027-01-05', '2027-01-07', CHICAGO)
    const moved = allDayFrom(trip, '2027-03-13', CHICAGO)
    expect(moved.allDay).toBe(true)
    expect(span(moved)).toEqual(['2027-03-13 00:00', '2027-03-15 23:59'])
  })

  it('gives an event without an end its one day', () => {
    const day = { ...allDayOn('2027-01-05', '2027-01-05', CHICAGO), endAt: null }
    expect(allDayFrom(day, '2027-01-06', CHICAGO)).toEqual(
      allDayOn('2027-01-06', '2027-01-06', CHICAGO),
    )
  })

  it('changes nothing on its first day, also for an event of another zone', () => {
    const trip = allDayOn('2027-01-05', '2027-01-07', 'UTC')
    expect(allDayFrom(trip, '2027-01-05', CHICAGO)).toEqual(trip)
  })
})

describe('in the hour the clocks show twice', () => {
  /** 1:30 to 2:00 on the second pass, 30 minutes. */
  const second = {
    startAt: '2027-11-07T07:30:00.000Z',
    endAt: '2027-11-07T08:00:00.000Z',
    allDay: false,
  }
  const minutes = ({ startAt, endAt }: { startAt: string; endAt: string }): number =>
    (Date.parse(endAt) - Date.parse(startAt)) / 60_000

  it('changes nothing for a move onto its own slot', () => {
    expect(movedBy(second, slotOf(second.startAt, CHICAGO), CHICAGO)).toEqual(second)
    expect(movedBy(second, { day: '2027-11-07', minute: 92 }, CHICAGO)).toEqual(second)
  })

  it('changes nothing for a start off the quarter', () => {
    const off = { ...timedAt({ day: '2027-01-05', minute: 605 }, CHICAGO), extra: 1 }
    const { startAt, endAt, allDay } = off
    expect(movedBy(off, { day: '2027-01-05', minute: 605 }, CHICAGO)).toEqual({
      startAt,
      endAt,
      allDay,
    })
  })

  it.each([
    [30, 90],
    [60, 60],
    [90, 90],
  ])('keeps %i minutes long a move to minute %i', (length, minute) => {
    const event = timedAt({ day: '2027-01-05', minute: 600 }, CHICAGO, length)
    const moved = movedBy(event, { day: '2027-11-07', minute }, CHICAGO)
    expect(minutes(moved)).toBe(length)
    expect(minutes(movedBy(moved, { day: '2027-11-09', minute }, CHICAGO))).toBe(length)
  })

  it('still counts a night over the change on the wall clock', () => {
    const night = timedAt({ day: '2027-01-05', minute: 1320 }, CHICAGO, 480)
    expect(minutes(movedBy(night, { day: '2027-11-06', minute: 1320 }, CHICAGO))).toBe(540)
  })

  it.each([
    ['2027-11-07T06:10:00.000Z', 75],
    ['2027-11-07T07:10:00.000Z', 120],
    ['2027-11-07T07:00:00.000Z', 120],
  ])('offers no time already past at %s', (now, minute) => {
    const next = nextFreeStart(Date.parse(now), CHICAGO)
    expect(next).toEqual({ day: '2027-11-07', minute })
    expect(Date.parse(instantOf(next, CHICAGO))).toBeGreaterThanOrEqual(Date.parse(now))
  })
})

it.each([
  [-20, 0],
  [7, 0],
  [8, 15],
  [600, 600],
  [1439, 1425],
])('snaps minute %i to %i, within the day', (minute, to) => {
  expect(snapped(minute)).toBe(to)
})

it('reads the day and the minute of the day from an instant', () => {
  expect(slotOf('2027-01-05T16:20:00.000Z', CHICAGO)).toEqual({ day: '2027-01-05', minute: 620 })
})

describe('nextFreeStart', () => {
  it.each([
    ['2027-01-05T16:00:00.000Z', '2027-01-05', 600],
    ['2027-01-05T16:00:01.000Z', '2027-01-05', 615],
    ['2027-01-06T05:50:00.000Z', '2027-01-06', 0],
    ['2027-03-14T07:50:00.000Z', '2027-03-14', 180],
  ])('is the next quarter hour from %s', (now, day, minute) => {
    expect(nextFreeStart(Date.parse(now), CHICAGO)).toEqual({ day, minute })
  })
})
