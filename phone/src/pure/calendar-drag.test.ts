import {
  columnAt,
  dropTime,
  EDGE_ZONE,
  edgeSpeed,
  MAX_SPEED,
  MIN_SPEED,
  scrolled,
} from './calendar-drag'
import type { DragTarget } from './calendar-drag'

const WEEK = ['2027-01-04', '2027-01-05', '2027-01-06']
const UTC = 'UTC'

const LUNCH = {
  startAt: '2027-01-05T12:00:00.000Z',
  endAt: '2027-01-05T13:00:00.000Z',
  allDay: false,
}

/** Held at 12:20 on its own day, and moved to `minute` on `day`. */
function lunchTo(day: string, minute: number): DragTarget {
  return { grabbed: { day: '2027-01-05', minute: 740 }, pointed: { day, minute } }
}

describe('columnAt', () => {
  it('finds the day under the finger', () => {
    expect(columnAt(0, 300, WEEK)).toBe('2027-01-04')
    expect(columnAt(99, 300, WEEK)).toBe('2027-01-04')
    expect(columnAt(100, 300, WEEK)).toBe('2027-01-05')
    expect(columnAt(299, 300, WEEK)).toBe('2027-01-06')
  })

  it('stays on the days shown when the finger leaves them', () => {
    expect(columnAt(-40, 300, WEEK)).toBe('2027-01-04')
    expect(columnAt(900, 300, WEEK)).toBe('2027-01-06')
  })
})

describe('dropTime', () => {
  it('moves by quarters of an hour from where the event was held', () => {
    expect(dropTime(LUNCH, lunchTo('2027-01-05', 740 + 52), UTC)).toEqual({
      startAt: '2027-01-05T12:45:00.000Z',
      endAt: '2027-01-05T13:45:00.000Z',
      allDay: false,
    })
  })

  it('moves to another day at the same time', () => {
    expect(dropTime(LUNCH, lunchTo('2027-01-06', 742), UTC)).toEqual({
      startAt: '2027-01-06T12:00:00.000Z',
      endAt: '2027-01-06T13:00:00.000Z',
      allDay: false,
    })
  })

  it('is null while the event is where it was', () => {
    expect(dropTime(LUNCH, lunchTo('2027-01-05', 740), UTC)).toBeNull()
    expect(dropTime(LUNCH, lunchTo('2027-01-05', 747), UTC)).toBeNull()
  })

  it('leaves an event off the quarters alone until it is really moved', () => {
    const odd = {
      startAt: '2027-01-05T12:10:00.000Z',
      endAt: '2027-01-05T12:40:00.000Z',
      allDay: false,
    }
    expect(dropTime(odd, lunchTo('2027-01-05', 745), UTC)).toBeNull()
    expect(dropTime(odd, lunchTo('2027-01-05', 760), UTC)?.startAt).toBe('2027-01-05T12:30:00.000Z')
    // Nearest to 12:20 is 12:15, which is a move.
    expect(dropTime(odd, lunchTo('2027-01-05', 750), UTC)?.startAt).toBe('2027-01-05T12:15:00.000Z')
  })

  it('starts on the day under the finger, from midnight to 11:45 PM', () => {
    expect(dropTime(LUNCH, lunchTo('2027-01-05', 5), UTC)?.startAt).toBe('2027-01-05T00:00:00.000Z')
    expect(dropTime(LUNCH, lunchTo('2027-01-05', 2000), UTC)?.startAt).toBe(
      '2027-01-05T23:45:00.000Z',
    )
  })

  it('keeps the length of an event over midnight, held by either of its parts', () => {
    const late = {
      startAt: '2027-01-04T22:30:00.000Z',
      endAt: '2027-01-05T01:00:00.000Z',
      allDay: false,
    }
    const byTheEvening = {
      grabbed: { day: '2027-01-04', minute: 1380 },
      pointed: { day: '2027-01-05', minute: 1320 },
    }
    expect(dropTime(late, byTheEvening, UTC)).toEqual({
      startAt: '2027-01-05T21:30:00.000Z',
      endAt: '2027-01-06T00:00:00.000Z',
      allDay: false,
    })
    const byTheMorning = {
      grabbed: { day: '2027-01-05', minute: 30 },
      pointed: { day: '2027-01-06', minute: 60 },
    }
    expect(dropTime(late, byTheMorning, UTC)).toEqual({
      startAt: '2027-01-05T23:00:00.000Z',
      endAt: '2027-01-06T01:30:00.000Z',
      allDay: false,
    })
  })

  it('goes past midnight only when it is held by the part after it', () => {
    const late = {
      startAt: '2027-01-04T23:00:00.000Z',
      endAt: '2027-01-05T01:00:00.000Z',
      allDay: false,
    }
    const byTheMorning = (minute: number): DragTarget => ({
      grabbed: { day: '2027-01-05', minute: 30 },
      pointed: { day: '2027-01-05', minute },
    })
    const byTheEvening = {
      grabbed: { day: '2027-01-04', minute: 1390 },
      pointed: { day: '2027-01-04', minute: 1500 },
    }
    expect(dropTime(late, byTheMorning(75), UTC)?.startAt).toBe('2027-01-04T23:45:00.000Z')
    expect(dropTime(late, byTheMorning(90), UTC)).toEqual({
      startAt: '2027-01-05T00:00:00.000Z',
      endAt: '2027-01-05T02:00:00.000Z',
      allDay: false,
    })
    expect(dropTime(late, byTheMorning(630), UTC)?.startAt).toBe('2027-01-05T09:00:00.000Z')
    expect(dropTime(late, byTheEvening, UTC)?.startAt).toBe('2027-01-04T23:45:00.000Z')
  })

  it('takes one from 11:45 PM on to midnight when its morning is dragged a little', () => {
    const late = {
      startAt: '2027-01-04T23:45:00.000Z',
      endAt: '2027-01-05T01:00:00.000Z',
      allDay: false,
    }
    const down = (minutes: number): DragTarget => ({
      grabbed: { day: '2027-01-05', minute: 30 },
      pointed: { day: '2027-01-05', minute: 30 + minutes },
    })
    expect(dropTime(late, down(8), UTC)).toEqual({
      startAt: '2027-01-05T00:00:00.000Z',
      endAt: '2027-01-05T01:15:00.000Z',
      allDay: false,
    })
    expect(dropTime(late, down(7), UTC)).toBeNull()
  })

  it('keeps the wall clock on a day the clocks change', () => {
    const zone = 'America/New_York'
    // 9 to 10 AM on the Saturday before the clocks go forward.
    const early = {
      startAt: '2027-03-13T14:00:00.000Z',
      endAt: '2027-03-13T15:00:00.000Z',
      allDay: false,
    }
    const target = {
      grabbed: { day: '2027-03-13', minute: 560 },
      pointed: { day: '2027-03-14', minute: 560 },
    }
    expect(dropTime(early, target, zone)).toEqual({
      startAt: '2027-03-14T13:00:00.000Z',
      endAt: '2027-03-14T14:00:00.000Z',
      allDay: false,
    })
  })

  it('is null when the clocks skip the new time back to the old one', () => {
    const zone = 'America/New_York'
    // 3 AM on the day 2 AM does not exist: 2 AM there is 3 AM.
    const three = {
      startAt: '2027-03-14T07:00:00.000Z',
      endAt: '2027-03-14T08:00:00.000Z',
      allDay: false,
    }
    const target = {
      grabbed: { day: '2027-03-14', minute: 180 },
      pointed: { day: '2027-03-14', minute: 120 },
    }
    expect(dropTime(three, target, zone)).toBeNull()
  })
})

describe('edgeSpeed', () => {
  const HEIGHT = 600

  it('is still away from the edges', () => {
    expect(edgeSpeed(EDGE_ZONE, HEIGHT)).toBe(0)
    expect(edgeSpeed(300, HEIGHT)).toBe(0)
    expect(edgeSpeed(HEIGHT - EDGE_ZONE, HEIGHT)).toBe(0)
  })

  it('goes faster the nearer the finger is to an edge', () => {
    const middle = (MIN_SPEED + MAX_SPEED) / 2
    expect(edgeSpeed(EDGE_ZONE / 2, HEIGHT)).toBe(-middle)
    expect(edgeSpeed(HEIGHT - EDGE_ZONE / 2, HEIGHT)).toBe(middle)
    expect(edgeSpeed(0, HEIGHT)).toBe(-MAX_SPEED)
    expect(edgeSpeed(HEIGHT, HEIGHT)).toBe(MAX_SPEED)
  })

  it('goes no faster past the edge, and nowhere before the grid is laid out', () => {
    expect(edgeSpeed(-200, HEIGHT)).toBe(-MAX_SPEED)
    expect(edgeSpeed(900, HEIGHT)).toBe(MAX_SPEED)
    expect(edgeSpeed(10, 0)).toBe(0)
  })
})

describe('scrolled', () => {
  it('goes on by the speed and the time, and stops at both ends', () => {
    expect(scrolled(100, 600, 500, 1000)).toBe(400)
    expect(scrolled(900, 600, 500, 1000)).toBe(1000)
    expect(scrolled(100, -600, 500, 1000)).toBe(0)
    expect(scrolled(20, 600, 500, -50)).toBe(0)
  })
})
