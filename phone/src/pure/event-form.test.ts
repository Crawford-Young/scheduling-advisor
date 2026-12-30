import {
  changesOf,
  draftOf,
  newDraft,
  rebased,
  type EditedEvent,
  type EventDraft,
} from './event-draft'
import {
  dayText,
  dayTimeText,
  endedAt,
  lasting,
  lengthsWith,
  minuteLabel,
  minutesWith,
  quarterAt,
  slotsOf,
  startedAt,
  timedAgain,
  withAllDay,
} from './event-form'

const ZONE = 'Europe/Berlin'
const DAY = '2027-01-05'
const NEXT = '2027-01-06'

/** A draft from 22:30 on, 45 minutes long. */
const LATE = newDraft({ day: DAY, minute: 22 * 60 + 30, timeZone: ZONE })
const instant = (text: string): string => new Date(text).toISOString()
const timeOf = ({ startAt, endAt, allDay }: EventDraft): object => ({ startAt, endAt, allDay })

describe('startedAt', () => {
  it('moves the end along, to the minute', () => {
    expect(timeOf(startedAt(LATE, { day: NEXT, minute: 7 * 60 + 5 }, ZONE))).toEqual({
      startAt: instant('2027-01-06T07:05+01:00'),
      endAt: instant('2027-01-06T07:50+01:00'),
      allDay: false,
    })
  })

  it('gives an event without an end the usual length', () => {
    const open = { ...LATE, endAt: null }
    expect(startedAt(open, { day: DAY, minute: 600 }, ZONE).endAt).toBe(
      instant('2027-01-05T10:45+01:00'),
    )
    const none = { ...LATE, startAt: null, endAt: null }
    expect(startedAt(none, { day: DAY, minute: 600 }, ZONE).startAt).toBe(
      instant('2027-01-05T10:00+01:00'),
    )
  })

  it('keeps the days of an all-day event', () => {
    const trip = endedAt(withAllDay(LATE, true, ZONE, 0), { day: NEXT, minute: 0 }, ZONE)
    expect(timeOf(startedAt(trip, { day: '2027-01-10', minute: 0 }, ZONE))).toEqual({
      startAt: instant('2027-01-10T00:00+01:00'),
      endAt: instant('2027-01-11T23:59+01:00'),
      allDay: true,
    })
  })
})

describe('endedAt', () => {
  it('takes a time after the start on the same day', () => {
    expect(endedAt(LATE, { day: DAY, minute: 23 * 60 }, ZONE).endAt).toBe(
      instant('2027-01-05T23:00+01:00'),
    )
  })

  it('takes a time before the start as one of the next day', () => {
    const over = endedAt(LATE, { day: DAY, minute: 30 }, ZONE)
    expect(over.endAt).toBe(instant('2027-01-06T00:30+01:00'))
    // And comes back from there when the time is after the start again.
    expect(endedAt(over, { day: NEXT, minute: 23 * 60 }, ZONE).endAt).toBe(
      instant('2027-01-05T23:00+01:00'),
    )
  })

  it('gets to a later hour over the time of the start', () => {
    const ten = newDraft({ day: DAY, minute: 600, timeZone: ZONE })
    const none = endedAt(ten, { day: DAY, minute: 600 }, ZONE)
    expect(none.endAt).toBe(none.startAt)
    expect(endedAt(none, { day: DAY, minute: 660 }, ZONE).endAt).toBe(
      instant('2027-01-05T11:00+01:00'),
    )
  })

  it('takes a day that was chosen as it is', () => {
    const later = endedAt(LATE, { day: '2027-01-07', minute: 23 * 60 }, ZONE)
    expect(later.endAt).toBe(instant('2027-01-07T23:00+01:00'))
    expect(endedAt(later, { day: '2027-01-07', minute: 60 }, ZONE).endAt).toBe(
      instant('2027-01-07T01:00+01:00'),
    )
    expect(endedAt(LATE, { day: '2027-01-04', minute: 23 * 60 }, ZONE).endAt).toBe(
      instant('2027-01-04T23:00+01:00'),
    )
  })

  it('ends an all-day event at the end of the day', () => {
    const day = withAllDay(LATE, true, ZONE, 0)
    expect(endedAt(day, { day: NEXT, minute: 0 }, ZONE).endAt).toBe(
      instant('2027-01-06T23:59+01:00'),
    )
  })

  it('has nothing to end without a start', () => {
    const none = { ...LATE, startAt: null, endAt: null }
    expect(endedAt(none, { day: DAY, minute: 600 }, ZONE)).toBe(none)
  })
})

describe('withAllDay', () => {
  it('takes the days the event is on, and comes back to a time', () => {
    const over = endedAt(LATE, { day: DAY, minute: 30 }, ZONE)
    const day = withAllDay(over, true, ZONE, 0)
    expect(timeOf(day)).toEqual({
      startAt: instant('2027-01-05T00:00+01:00'),
      endAt: instant('2027-01-06T23:59+01:00'),
      allDay: true,
    })
    expect(timeOf(withAllDay(day, false, ZONE, 600))).toEqual({
      startAt: instant('2027-01-05T10:00+01:00'),
      endAt: instant('2027-01-05T10:45+01:00'),
      allDay: false,
    })
  })

  it('keeps an event that ends at midnight on its own day', () => {
    const toMidnight = endedAt(LATE, { day: NEXT, minute: 0 }, ZONE)
    expect(withAllDay(toMidnight, true, ZONE, 0).endAt).toBe(instant('2027-01-05T23:59+01:00'))
  })

  it('at the start itself stays there when the start moves, not a minute long', () => {
    const ten = newDraft({ day: DAY, minute: 600, timeZone: ZONE })
    const none = endedAt(ten, { day: DAY, minute: 600 }, ZONE)
    const later = startedAt(none, { day: DAY, minute: 660 }, ZONE)
    expect(later).toMatchObject({
      startAt: instant('2027-01-05T11:00+01:00'),
      endAt: instant('2027-01-05T11:00+01:00'),
    })
  })

  it('before the start stays where it was picked when the start moves, not a minute long', () => {
    const ten = newDraft({ day: NEXT, minute: 600, timeZone: ZONE })
    const before = endedAt(ten, { day: DAY, minute: 645 }, ZONE)
    const later = startedAt(before, { day: NEXT, minute: 660 }, ZONE)
    expect(later).toMatchObject({ startAt: instant('2027-01-06T11:00+01:00'), endAt: before.endAt })
    expect(startedAt(later, { day: DAY, minute: 600 }, ZONE)).toMatchObject({
      startAt: instant('2027-01-05T10:00+01:00'),
      endAt: instant('2027-01-05T10:45+01:00'),
    })
  })

  it('takes the day of the start when there is no end, and nothing without a start', () => {
    const open = { ...LATE, endAt: null }
    expect(withAllDay(open, true, ZONE, 0).endAt).toBe(instant('2027-01-05T23:59+01:00'))
    const none = { ...LATE, startAt: null, endAt: null }
    expect(withAllDay(none, true, ZONE, 0)).toBe(none)
  })
})

describe('an all-day event that was made in another zone', () => {
  /** January 5 and 6 in New York, looked at in Berlin. */
  const trip = {
    ...LATE,
    startAt: instant('2027-01-05T00:00-05:00'),
    endAt: instant('2027-01-06T23:59-05:00'),
    allDay: true,
  }

  it('is on the days it was made for', () => {
    expect(slotsOf(trip, ZONE)).toEqual({
      start: { day: DAY, minute: 0 },
      end: { day: NEXT, minute: 1439 },
    })
  })

  it('that ends at midnight is not on the day after', () => {
    const one = { ...trip, startAt: instant('2027-01-05T00:00+01:00') }
    const until = { ...one, endAt: instant('2027-01-06T00:00+01:00') }
    expect(slotsOf(until, ZONE).end?.day).toBe(DAY)
  })

  it('keeps its first day when it ends on another one or gets a time', () => {
    expect(endedAt(trip, { day: DAY, minute: 0 }, ZONE).startAt).toBe(
      instant('2027-01-05T00:00+01:00'),
    )
    const west = 'America/Los_Angeles'
    expect(withAllDay(trip, false, west, 600).startAt).toBe(instant('2027-01-05T10:00-08:00'))
  })
})

it('has no slots without a time', () => {
  expect(slotsOf({ startAt: null, endAt: null, allDay: true }, ZONE)).toEqual({
    start: null,
    end: null,
  })
  expect(slotsOf({ ...LATE, endAt: null }, ZONE)).toEqual({
    start: { day: DAY, minute: 22 * 60 + 30 },
    end: null,
  })
})

describe('lasting', () => {
  it('ends that much later, past midnight too, and leaves the start alone', () => {
    const long = lasting(LATE, 120, ZONE)
    expect(long.startAt).toBe(LATE.startAt)
    expect(long.endAt).toBe(instant('2027-01-06T00:30+01:00'))
  })

  it.each([
    ['01:30-04:00', 30, '01:00-05:00'],
    ['01:00-05:00', 30, '01:30-05:00'],
    ['01:00-05:00', 90, '02:30-05:00'],
  ])('from %s in the hour shown twice, %i minutes end at %s', (start, minutes, end) => {
    const startAt = instant(`2026-11-01T${start}`)
    expect(lasting({ ...LATE, startAt }, minutes, 'America/New_York').endAt).toBe(
      instant(`2026-11-01T${end}`),
    )
  })

  it('has nothing to end without a start', () => {
    const none = { ...LATE, startAt: null, endAt: null }
    expect(lasting(none, 120, ZONE)).toBe(none)
  })
})

describe('timedAgain', () => {
  const long = lasting(LATE, 120, ZONE)
  const day = withAllDay(long, true, ZONE, 0)

  it.each([DAY, '2027-01-10'])('keeps what was entered since then, on %s', (first) => {
    const entered = { title: 'Tea', location: 'Mill', description: 'Cups', color: 'teal' }
    const typed = { ...startedAt(day, { day: first, minute: 0 }, ZONE), ...entered, fixed: true }
    expect(timedAgain(typed, long, ZONE)).toMatchObject({ ...entered, fixed: true })
  })

  it('has the time it had before, to the instant', () => {
    expect(timeOf(timedAgain(day, long, ZONE))).toEqual(timeOf(long))
    const open = { ...LATE, endAt: null }
    expect(timeOf(timedAgain(withAllDay(open, true, ZONE, 0), open, ZONE))).toEqual(timeOf(open))
  })

  it('has that time on the day chosen since then', () => {
    const later = startedAt(day, { day: '2027-01-10', minute: 0 }, ZONE)
    expect(timeOf(timedAgain(later, long, ZONE))).toEqual({
      startAt: instant('2027-01-10T22:30+01:00'),
      endAt: instant('2027-01-11T00:30+01:00'),
      allDay: false,
    })
  })

  it('starts in the morning when it never had a time', () => {
    expect(timedAgain(day, null, ZONE).startAt).toBe(instant('2027-01-05T09:00+01:00'))
  })
})

describe('a draft whose event was changed elsewhere (rebased)', () => {
  const OLD: EditedEvent = {
    title: 'Pottery',
    startAt: instant('2027-01-05T17:00Z'),
    endAt: instant('2027-01-05T18:00Z'),
    allDay: false,
    location: 'Mill Lane',
    description: null,
    color: null,
    fixed: false,
    seriesId: null,
  }
  const NOW: EditedEvent = {
    ...OLD,
    startAt: instant('2027-01-05T19:00Z'),
    endAt: instant('2027-01-05T20:00Z'),
    location: 'Oak Street',
    color: 'teal',
  }
  const draft = { ...OLD, location: 'Mill Lane', description: '' }

  it('keeps what the person changed, and takes the rest as it is now', () => {
    expect(rebased(OLD, NOW, { ...draft, title: 'Clay' })).toMatchObject({
      title: 'Clay',
      startAt: NOW.startAt,
      endAt: NOW.endAt,
      location: 'Oak Street',
      color: 'teal',
      fixed: false,
    })
  })

  it('keeps a time as a whole', () => {
    const longer = { ...draft, endAt: instant('2027-01-05T18:30Z') }
    expect(rebased(OLD, NOW, longer)).toMatchObject({
      startAt: OLD.startAt,
      endAt: longer.endAt,
      allDay: false,
    })
  })

  it('sends only the title a second time after the time was changed elsewhere', () => {
    const draft = rebased(OLD, NOW, { ...draftOf(OLD), title: 'Clay' })

    expect(changesOf(NOW, draft)).toEqual({ title: 'Clay' })
    expect(draft.startAt).toBe(NOW.startAt)
  })
})

describe('the words', () => {
  it.each([
    [DAY, 'Tue, 6:30 PM'],
    ['2027-01-11', 'Mon, 6:30 PM'],
    ['2027-01-12', 'Tue, Jan 12, 6:30 PM'],
    ['2027-01-04', 'Mon, Jan 4, 6:30 PM'],
    ['2028-01-05', 'Wed, Jan 5, 2028, 6:30 PM'],
  ])('names %s shortly while no other day has that name', (day, text) => {
    const { startAt } = newDraft({ day, minute: 18 * 60 + 30, timeZone: ZONE })
    expect(dayTimeText(startAt, { today: DAY, timeZone: ZONE, use24h: false })).toBe(text)
  })

  it('names a day alone, and has words for no time', () => {
    const clock = { today: DAY, timeZone: ZONE, use24h: true }
    expect(dayTimeText(LATE.startAt, clock)).toBe('Tue, 22:30')
    expect(dayText(DAY, DAY)).toBe('Tue')
    expect(dayTimeText(null, clock)).toBe('Not set')
  })

  it('has two digits for a minute', () => {
    expect([0, 5, 45].map(minuteLabel)).toEqual(['00', '05', '45'])
  })
})

it('offers a length or a minute that is not on the list where it belongs', () => {
  expect(lengthsWith(45)).toEqual([15, 30, 45, 60, 90, 120, 180, 240])
  expect(lengthsWith(50)).toEqual([15, 30, 45, 50, 60, 90, 120, 180, 240])
  expect(minutesWith(30)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55])
  expect(minutesWith(59)).toHaveLength(13)
})

it('finds the quarter hour under a finger', () => {
  expect(quarterAt(0)).toBe(0)
  expect(quarterAt(629.9)).toBe(615)
  expect(quarterAt(630)).toBe(630)
  expect(quarterAt(-3)).toBe(0)
  expect(quarterAt(1500)).toBe(1425)
})
