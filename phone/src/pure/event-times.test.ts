import { zonedTime } from './days'
import {
  allDayFrom,
  allDayOn,
  instantOf,
  lengthOf,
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
/** An event that starts somewhere else, as long as it was. */
const movedTo = (time: { startAt: string; endAt: string }, day: string, minute: number) =>
  timedAt({ day, minute }, CHICAGO, lengthOf(time.startAt, time.endAt, CHICAGO))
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

describe('the length of an event', () => {
  const lunch = timedAt({ day: '2027-01-05', minute: 720 }, CHICAGO, 90)

  it('is counted on the wall clock over a night that changes the clocks', () => {
    const night = timedAt({ day: '2027-01-05', minute: 1320 }, CHICAGO, 480)
    expect(span(movedTo(night, '2027-03-13', 1320))).toEqual([
      '2027-03-13 22:00',
      '2027-03-14 06:00',
    ])
  })

  it('is the real one when the clock went back within the event', () => {
    // 1:45 before the clocks go back to 1:15 after it.
    const time = {
      startAt: '2027-11-07T06:45:00.000Z',
      endAt: '2027-11-07T07:15:00.000Z',
      allDay: false,
    }
    expect(span(movedTo(time, '2027-11-09', 60))).toEqual(['2027-11-09 01:00', '2027-11-09 01:30'])
  })

  it('is never nothing', () => {
    const { startAt } = lunch
    const moment = { startAt, endAt: startAt, allDay: false }
    expect(span(movedTo(moment, '2027-01-06', 60))).toEqual([
      '2027-01-06 01:00',
      '2027-01-06 01:01',
    ])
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
  const minutes = ({ startAt, endAt }: { startAt: string; endAt: string }): number =>
    (Date.parse(endAt) - Date.parse(startAt)) / 60_000

  it.each([
    [30, 90],
    [60, 60],
    [90, 90],
  ])('keeps %i minutes long from minute %i', (length, minute) => {
    const event = timedAt({ day: '2027-01-05', minute: 600 }, CHICAGO, length)
    const moved = movedTo(event, '2027-11-07', minute)
    expect(minutes(moved)).toBe(length)
    expect(minutes(movedTo(moved, '2027-11-09', minute))).toBe(length)
  })

  it('still counts a night over the change on the wall clock', () => {
    const night = timedAt({ day: '2027-01-05', minute: 1320 }, CHICAGO, 480)
    expect(minutes(movedTo(night, '2027-11-06', 1320))).toBe(540)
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
