import { addDays } from './days'
import {
  openingMinute,
  partLabel,
  partTime,
  partsByDay,
  whenLines,
  type DayPart,
} from './calendar-parts'
import type { ScheduleEvent } from './types'

const TODAY = '2027-01-05'
const TOMORROW = '2027-01-06'
const NEW_YORK = 'America/New_York'
const at = (time: string, date = TODAY): string => `${date}T${time}:00.000Z`

function event(
  id: string,
  startAt: string,
  endAt: string | null,
  over: Partial<ScheduleEvent> = {},
): ScheduleEvent {
  return {
    id,
    title: id,
    startAt,
    localDate: startAt.slice(0, 10),
    endAt,
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    location: null,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
    ...over,
  }
}

function timed(events: ScheduleEvent[], date: string, timeZone = 'UTC'): readonly DayPart[] {
  return partsByDay(events, [date], timeZone)[0]!.timed
}

function minutes(events: ScheduleEvent[], date: string, timeZone = 'UTC'): (readonly number[])[] {
  return timed(events, date, timeZone).map((part) => [part.startMinute, part.endMinute])
}

describe('the part of an event on a day', () => {
  it('is the whole of an event within the day', () => {
    const [part] = timed([event('a', at('17:30'), at('18:30'))], TODAY)
    expect(part).toMatchObject({
      date: TODAY,
      startMinute: 1050,
      endMinute: 1110,
      fromBefore: false,
      toAfter: false,
    })
    expect(timed([event('a', at('17:30'), at('18:30'))], TOMORROW)).toEqual([])
  })

  it('splits an event that runs past midnight', () => {
    const film = event('film', at('22:30'), at('00:30', TOMORROW))
    expect(timed([film], TODAY)[0]).toMatchObject({
      startMinute: 1350,
      endMinute: 1440,
      fromBefore: false,
      toAfter: true,
    })
    expect(timed([film], TOMORROW)[0]).toMatchObject({
      startMinute: 0,
      endMinute: 30,
      fromBefore: true,
      toAfter: false,
    })
  })

  it('fills the days in the middle of a long one', () => {
    const trip = event('trip', at('17:00'), at('15:00', '2027-01-08'))
    expect(minutes([trip], TOMORROW)).toEqual([[0, 1440]])
    expect(minutes([trip], '2027-01-08')).toEqual([[0, 900]])
  })

  it('keeps an event that ends at midnight on its own day', () => {
    const late = event('late', at('23:00'), at('00:00', TOMORROW))
    expect(timed([late], TODAY)[0]).toMatchObject({ endMinute: 1440, toAfter: false })
    expect(timed([late], TOMORROW)).toEqual([])
  })

  it('has no length without an end, or with one before the start', () => {
    expect(minutes([event('a', at('16:00'), null)], TODAY)).toEqual([[960, 960]])
    expect(minutes([event('a', at('16:00'), at('15:00'))], TODAY)).toEqual([[960, 960]])
    // At midnight itself it still belongs to the day that begins.
    expect(minutes([event('a', at('00:00'), null)], TODAY)).toEqual([[0, 0]])
  })

  it('stands at the wall time on a day of 23 hours', () => {
    // Clocks go from 2:00 to 3:00 on March 14.
    const early = event('early', '2027-03-14T06:30:00.000Z', '2027-03-14T07:30:00.000Z')
    expect(minutes([early], '2027-03-14', NEW_YORK)).toEqual([[90, 210]])
  })

  it('never ends above its start on a day of 25 hours', () => {
    // 1:50 the first time round to 1:10 the second.
    const twice = event('twice', '2027-11-07T05:50:00.000Z', '2027-11-07T06:10:00.000Z')
    expect(minutes([twice], '2027-11-07', NEW_YORK)).toEqual([[110, 110]])
    const evening = event('evening', '2027-11-07T23:00:00.000Z', '2027-11-08T00:00:00.000Z')
    expect(minutes([evening], '2027-11-07', NEW_YORK)).toEqual([[1080, 1140]])
  })
})

describe('partsByDay', () => {
  it('keeps all-day events apart, on each of their days', () => {
    const fair = event('fair', at('00:00'), at('23:59', TOMORROW), { allDay: true })
    const call = event('call', at('09:00'), at('10:00'))
    const days = partsByDay([call, fair], [TODAY, TOMORROW, '2027-01-07'], 'UTC')
    expect(days.map((day) => day.date)).toEqual([TODAY, TOMORROW, '2027-01-07'])
    expect(days.map((day) => day.allDay.map((part) => part.event.id))).toEqual([
      ['fair'],
      ['fair'],
      [],
    ])
    expect(days.map((day) => day.timed.map((part) => part.event.id))).toEqual([['call'], [], []])
  })

  // As stored: 00:00 to 23:59 where it was made.
  it.each([
    ['from a zone ahead of it', '05:00', '2027-01-05', '04:59', '2027-01-06', ['2027-01-05']],
    ['two days long', '05:00', '2027-01-05', '04:59', '2027-01-07', ['2027-01-05', '2027-01-06']],
    ['on a 23 hour day', '06:00', '2027-03-14', '04:59', '2027-03-15', ['2027-03-14']],
    ['on a 25 hour day', '05:00', '2027-11-07', '05:59', '2027-11-08', ['2027-11-07']],
  ])('puts an all-day event %s on its own days', (_, from, first, to, last, expected) => {
    const fair = event('fair', at(from, first), at(to, last), { allDay: true })
    const around = [-1, 0, 1, 2].map((n) => addDays(expected[0]!, n))
    const days = partsByDay([fair], around, 'America/Chicago')
    expect(days.filter((day) => day.allDay.length > 0).map((day) => day.date)).toEqual(expected)
  })

  it('gives an all-day event with no length one day', () => {
    const fair = event('fair', at('00:00'), null, { allDay: true })
    const days = partsByDay([fair], [TODAY, TOMORROW], 'UTC')
    expect(days.map((day) => day.allDay.length)).toEqual([1, 0])
  })

  it('reads in time order, what goes on from the day before first', () => {
    const events = [
      event('late', at('20:00'), at('21:00')),
      event('short', at('09:00'), at('09:15')),
      event('long', at('09:00'), at('11:00')),
      event('night', at('23:00', '2027-01-04'), at('01:00')),
      event('midnight', at('00:00'), at('00:30')),
    ]
    expect(timed(events, TODAY).map((part) => part.event.id)).toEqual([
      'night',
      'midnight',
      'long',
      'short',
      'late',
    ])
  })
})

describe('the words for a part', () => {
  const say = (e: ScheduleEvent, date = TODAY): string => {
    const [day] = partsByDay([e], [date], 'UTC')
    return partTime([...day!.allDay, ...day!.timed][0]!, 'UTC', false)
  }

  it('says when it is', () => {
    expect(say(event('a', at('17:30'), at('18:30')))).toBe('5:30 to 6:30 PM')
    expect(say(event('a', at('17:30'), null))).toBe('5:30 PM')
    expect(say(event('a', at('00:00'), at('23:59'), { allDay: true }))).toBe('all day')
  })

  it('says what part of a longer event the day has', () => {
    const film = event('film', at('22:30'), at('00:30', TOMORROW))
    expect(say(film)).toBe('10:30 PM to 12:30 AM')
    expect(say(film, TOMORROW)).toBe('until 12:30 AM')
    const trip = event('trip', at('17:00'), at('18:00', '2027-01-08'))
    expect(say(trip)).toBe('from 5:00 PM')
    expect(say(trip, TOMORROW)).toBe('all day')
  })

  it('makes one label of title, day, time and fixed', () => {
    const label = (e: ScheduleEvent): string => partLabel(timed([e], TODAY)[0]!, 'UTC', false)
    expect(label(event('Pottery class', at('17:30'), at('18:30'), { fixed: true }))).toBe(
      'Pottery class, Tuesday, January 5, 5:30 to 6:30 PM, fixed',
    )
    expect(label(event('Bike ride', at('17:30'), at('18:30'), { location: 'Canal' }))).toBe(
      'Bike ride, Tuesday, January 5, 5:30 to 6:30 PM, Canal',
    )
  })
})

describe('whenLines', () => {
  const when = (startAt: string, endAt: string | null, allDay = false): readonly string[] =>
    whenLines(event('a', startAt, endAt, { allDay }), TODAY, 'UTC', false)

  it('gives the day and the time', () => {
    expect(when(at('17:30'), at('18:30'))).toEqual(['Tuesday, January 5', '5:30 to 6:30 PM'])
    expect(when(at('17:30'), null)).toEqual(['Tuesday, January 5', '5:30 PM'])
    expect(when(at('22:30'), at('00:30', TOMORROW))).toEqual([
      'Tuesday, January 5',
      '10:30 PM to 12:30 AM',
    ])
  })

  it('names both ends of one that lasts a day or more', () => {
    expect(when(at('17:00'), at('15:00', '2027-01-08'))).toEqual([
      'From Tuesday, January 5, 5:00 PM',
      'to Friday, January 8, 3:00 PM',
    ])
  })

  it('names the days of an all-day event', () => {
    expect(when(at('00:00'), at('23:59'), true)).toEqual(['Tuesday, January 5', 'All day'])
    expect(when(at('00:00'), at('23:59', TOMORROW), true)).toEqual([
      'Tuesday, January 5 to Wednesday, January 6',
      'All day',
    ])
  })

  it('adds the year when it is not this one', () => {
    expect(when(at('09:00', '2028-01-05'), at('10:00', '2028-01-05'))[0]).toBe(
      'Wednesday, January 5, 2028',
    )
  })
})

describe('openingMinute', () => {
  const NOW = Date.parse(at('16:52'))
  const open = (events: ScheduleEvent[], dates: string[]): number =>
    openingMinute(partsByDay(events, dates, 'UTC'), NOW, 'UTC')

  it('is an hour before now when today is on show, and never before midnight', () => {
    expect(open([event('a', at('09:00'), null)], ['2027-01-04', TODAY])).toBe(952)
    const early = Date.parse(at('00:20'))
    expect(openingMinute(partsByDay([], [TODAY], 'UTC'), early, 'UTC')).toBe(0)
  })

  it('is an hour before the first event of other days', () => {
    const events = [
      event('night', at('23:00'), at('02:00', TOMORROW)),
      event('noon', at('12:00', TOMORROW), at('13:00', TOMORROW)),
      event('ten', at('10:00', '2027-01-07'), at('11:00', '2027-01-07')),
    ]
    expect(open(events, [TOMORROW, '2027-01-07'])).toBe(540)
  })

  it('is the morning when nothing starts', () => {
    expect(open([], [TOMORROW])).toBe(420)
    expect(open([event('night', at('23:00'), at('02:00', TOMORROW))], [TOMORROW])).toBe(420)
  })
})
