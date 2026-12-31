import { buildDay, datesWithEvents, restLabel, stepLabel, type Day, type DayInput } from './today'
import type { Habit, Habits, ScheduleEvent, SessionCheckIn } from './types'

const TODAY = '2027-01-05'
const at = (time: string, date = TODAY): string => `${date}T${time}:00.000Z`

function event(id: string, start: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent {
  return {
    id,
    title: id,
    startAt: start,
    localDate: start.slice(0, 10),
    endAt: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: true,
    seriesId: null,
    location: null,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
    ...over,
  }
}

function checkedIn(time: string): SessionCheckIn {
  return { kind: 'session', answer: 'did', routeId: 'r', results: [], checkedInAt: at(time) }
}

function habits(...list: Partial<Habit>[]): Habits {
  return {
    timeZone: 'UTC',
    weekStart: '2027-01-03',
    weekEnd: '2027-01-09',
    habits: list.map((habit) => ({
      id: 's',
      title: 'Habit',
      pattern: 'Daily',
      weeklyTarget: 5,
      completedThisWeek: 2,
      nextStartAt: null,
      ...habit,
    })),
  }
}

function day(events: ScheduleEvent[], over: Partial<DayInput> = {}): Day {
  return buildDay({
    events,
    habits: null,
    date: TODAY,
    nowMs: Date.parse(at('16:52')),
    timeZone: 'UTC',
    use24h: false,
    ...over,
  })
}

const summary = (result: Day): [string, string, string][] =>
  result.path.map((step) => [step.event.id, step.state, step.timeText])

const stretch = event('Stretch', at('07:00'), { status: 'completed', checkIn: checkedIn('07:20') })
const strength = event('Strength', at('17:30'), { hasPlan: true })
const guitar = event('Guitar', at('19:15'))

describe('buildDay: the habit path', () => {
  it('puts the tracked events in time order with their states and texts', () => {
    expect(summary(day([guitar, stretch, strength]))).toEqual([
      ['Stretch', 'done', 'Done at 7:20 AM'],
      ['Strength', 'next', 'Next, 5:30 PM'],
      ['Guitar', 'later', '7:15 PM, 30 min'],
    ])
  })

  it('says only "Done" for an event ticked without a check-in', () => {
    const ticked = event('Walk', at('08:00'), { status: 'completed' })
    expect(summary(day([ticked]))).toEqual([['Walk', 'done', 'Done']])
  })

  it('calls an earlier event left undone missed, and says only its time', () => {
    const early = event('Walk', at('08:00'))
    expect(summary(day([early, strength]))).toEqual([
      ['Walk', 'missed', '8:00 AM'],
      ['Strength', 'next', 'Next, 5:30 PM'],
    ])
  })

  it('keeps an event that has started but not ended as next', () => {
    const running = event('Walk', at('16:45'))
    expect(day([running, strength]).path[0]?.state).toBe('next')
  })

  it('takes an event with no end for as long as its block in the calendar', () => {
    const begun = event('Walk', at('16:30'), { endAt: null })
    expect(day([begun, strength]).path.map((s) => s.state)).toEqual(['next', 'later'])
    const open = event('Walk', at('16:28'), { endAt: null })
    expect(day([open, strength]).path.map((s) => s.state)).toEqual(['missed', 'next'])
  })

  it('takes the first undone one when everything left is past', () => {
    const walk = event('Walk', at('08:00'))
    const run = event('Run', at('09:00'))
    expect(summary(day([stretch, walk, run]))).toEqual([
      ['Stretch', 'done', 'Done at 7:20 AM'],
      ['Walk', 'next', 'Next, 8:00 AM'],
      ['Run', 'missed', '9:00 AM'],
    ])
  })

  it('has no next on another day: past is missed, future is later', () => {
    const past = day([event('Walk', at('08:00', '2027-01-04'))], { date: '2027-01-04' })
    expect(summary(past)).toEqual([['Walk', 'missed', '8:00 AM']])
    const future = day([event('Walk', at('08:00', '2027-01-06'))], { date: '2027-01-06' })
    expect(summary(future)).toEqual([['Walk', 'later', '8:00 AM, 30 min']])
  })

  it('puts an all-day habit first, still open for the whole day', () => {
    const water = event('Water', at('00:00'), { allDay: true, endAt: null })
    expect(summary(day([strength, water]))).toEqual([
      ['Water', 'next', 'Next, all day'],
      ['Strength', 'later', '5:30 PM, 30 min'],
    ])
    expect(day([water], { date: TODAY, nowMs: Date.parse(at('23:59')) }).path[0]?.state).toBe(
      'next',
    )
    const later = event('Water', at('00:00', '2027-01-06'), { allDay: true, endAt: null })
    expect(day([later], { date: '2027-01-06' }).path[0]?.timeText).toBe('All day')
    const before = event('Water', at('00:00', '2027-01-04'), { allDay: true, endAt: null })
    expect(day([before], { date: '2027-01-04' }).path[0]?.state).toBe('missed')
  })

  it('picks one neutral icon from what the event is', () => {
    const events = [
      stretch,
      strength,
      event('Series', at('18:00'), { seriesId: 's' }),
      event('Once', at('19:00')),
    ]
    expect(day(events).path.map((s) => s.icon)).toEqual(['check', 'dumbbell', 'repeat', 'circle'])
  })

  it('passes the colour name through', () => {
    const blue = event('Walk', at('18:00'), { color: 'blue' })
    expect(day([blue]).path[0]?.event.color).toBe('blue')
  })

  it('writes 24 hour times', () => {
    expect(day([strength], { use24h: true }).path[0]?.timeText).toBe('Next, 17:30')
  })
})

describe('buildDay: events already answered', () => {
  const answer = (value: 'did' | 'didnt'): SessionCheckIn => ({
    ...checkedIn('08:40'),
    answer: value,
  })
  const skipped = event('Walk', at('08:00'), { checkIn: answer('didnt') })
  const run = event('Run', at('18:00'))

  it('says "Not done" for one answered "didn\'t", and never makes it next', () => {
    const later = event('Swim', at('17:00'), { checkIn: answer('didnt') })
    expect(summary(day([skipped, later, run]))).toEqual([
      ['Walk', 'skipped', 'Not done'],
      ['Swim', 'skipped', 'Not done'],
      ['Run', 'next', 'Next, 6:00 PM'],
    ])
    expect(day([skipped]).path.map((s) => s.state)).toEqual(['skipped'])
  })

  it('keeps the icon of what the event is', () => {
    expect(day([{ ...skipped, hasPlan: true }]).path[0]?.icon).toBe('dumbbell')
  })

  it('counts one answered "did" as done even if it was unticked since', () => {
    const unticked = event('Walk', at('18:00'), { checkIn: answer('did') })
    expect(summary(day([unticked]))).toEqual([['Walk', 'done', 'Done at 8:40 AM']])
  })

  it('gives no time for one ticked after answering "didn\'t"', () => {
    const ticked = { ...skipped, status: 'completed' as const }
    expect(summary(day([ticked]))).toEqual([['Walk', 'done', 'Done']])
  })

  it('leaves an answered one out of what is to go', () => {
    expect(day([stretch, skipped, run]).line).toBe('One down, one to go. Next is Run at 6:00 PM.')
    expect(day([skipped, run]).line).toBe('One to go. Next is Run at 6:00 PM.')
  })

  it('has nothing left, but not all done, once the rest are answered', () => {
    expect(day([stretch, skipped]).line).toBe('Nothing left for today.')
    expect(day([skipped]).line).toBe('Nothing left for today.')
  })
})

describe('buildDay: the moment an event ends', () => {
  it('counts it as over', () => {
    const walk = event('Walk', at('08:00'), { endAt: at('09:00') })
    const run = event('Run', at('18:00'))
    const states = (nowMs: number): unknown => day([walk, run], { nowMs }).path.map((s) => s.state)
    expect(states(Date.parse(at('09:00')) - 1)).toEqual(['next', 'later'])
    expect(states(Date.parse(at('09:00')))).toEqual(['missed', 'next'])
  })
})

describe('buildDay: week progress', () => {
  const session = event('Walk', at('18:00'), { seriesId: 's' })
  const progressOf = (over: Partial<Habit>, input: Partial<DayInput> = {}): unknown =>
    day([session], { habits: habits(over), ...input }).path[0]?.progress

  it('counts this week against the target, with a bar for each', () => {
    expect(progressOf({})).toEqual({ text: '2 of 5 this week', segments: 5, filled: 2 })
  })

  it('fills every bar when over the target', () => {
    expect(progressOf({ completedThisWeek: 6 })).toEqual({
      text: '6 of 5 this week',
      segments: 5,
      filled: 5,
    })
  })

  it('draws up to seven bars, and none past that', () => {
    expect(progressOf({ weeklyTarget: 7 })).toMatchObject({ segments: 7 })
    expect(progressOf({ weeklyTarget: 8 })).toEqual({
      text: '2 of 8 this week',
      segments: null,
      filled: 2,
    })
  })

  it('shows none without a target, a matching habit, a series or the habits', () => {
    expect(progressOf({ weeklyTarget: null })).toBeNull()
    expect(progressOf({ id: 'other' })).toBeNull()
    expect(day([strength], { habits: habits({}) }).path[0]?.progress).toBeNull()
    expect(day([session]).path[0]?.progress).toBeNull()
  })

  it('shows it on the first and the last day of that week', () => {
    for (const date of ['2027-01-03', '2027-01-09']) {
      const other = event('Walk', at('18:00', date), { seriesId: 's' })
      expect(day([other], { habits: habits({}), date }).path[0]?.progress).not.toBeNull()
    }
  })

  it('shows none for a day outside the week the habits count', () => {
    for (const date of ['2027-01-02', '2027-01-10']) {
      const other = event('Walk', at('18:00', date), { seriesId: 's' })
      expect(day([other], { habits: habits({}), date }).path[0]?.progress).toBeNull()
    }
  })
})

describe('buildDay: the rest of the day', () => {
  const untracked = (id: string, start: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent =>
    event(id, start, { tracked: false, ...over })
  const rows = (result: Day): [string, string][] =>
    result.rest.map((row) => [row.event.id, row.timeText])

  it('lists untracked events by time, all-day ones first', () => {
    const result = day([
      untracked('Call', at('20:00'), { fixed: true }),
      untracked('Parcel', at('17:00')),
      untracked('Holiday', at('00:00'), { allDay: true, endAt: at('23:59') }),
    ])
    expect(rows(result)).toEqual([
      ['Holiday', 'All day'],
      ['Parcel', '5:00 PM'],
      ['Call', '8:00 PM'],
    ])
    expect(result.path).toEqual([])
  })

  it('keeps an event running past midnight on its start day, then says until when', () => {
    const late = event('Late', at('23:00', '2027-01-04'), { endAt: at('01:00') })
    expect(rows(day([late, untracked('Parcel', at('00:30'))]))).toEqual([
      ['Late', 'until 1:00 AM'],
      ['Parcel', '12:30 AM'],
    ])
    expect(day([late]).path).toEqual([])
    const startDay = day([late], { date: '2027-01-04' })
    expect(summary(startDay)).toEqual([['Late', 'missed', '11:00 PM']])
    expect(startDay.rest).toEqual([])
  })

  it('does not carry over an event that ends at midnight', () => {
    const late = untracked('Late', at('23:00', '2027-01-04'), { endAt: at('00:00') })
    expect(day([late]).rest).toEqual([])
  })

  it('shows an event covering the whole day as all day', () => {
    const trip = untracked('Trip', at('09:00', '2027-01-04'), { endAt: at('09:00', '2027-01-06') })
    expect(rows(day([trip]))).toEqual([['Trip', 'All day']])
  })

  it('leaves out events of other days', () => {
    const result = day([
      untracked('Before', at('10:00', '2027-01-04')),
      untracked('After', at('10:00', '2027-01-06')),
      untracked('Open', at('10:00', '2027-01-04'), { endAt: null }),
    ])
    expect(result).toMatchObject({ path: [], rest: [] })
  })

  it('decides the day in the given zone, not by the date the answer carried', () => {
    const early = untracked('Early', at('03:00', '2027-01-06'))
    expect(rows(day([early], { timeZone: 'America/New_York' }))).toEqual([['Early', '10:00 PM']])
  })
})

describe('buildDay: the line', () => {
  const done = (id: string, time: string): ScheduleEvent =>
    event(id, at(time), { status: 'completed' })

  it('counts what is down and names what is next', () => {
    const events = [stretch, strength, guitar, event('Read', at('21:30'))]
    expect(day(events).line).toBe('One down, three to go. Next is Strength at 5:30 PM.')
  })

  it('counts only what is to go when nothing is done', () => {
    expect(day([strength, guitar]).line).toBe('Two to go. Next is Strength at 5:30 PM.')
  })

  it('counts habit events only', () => {
    const call = event('Call', at('20:00'), { tracked: false })
    expect(day([call]).line).toBe('No habits today.')
    expect(day([stretch, call]).line).toBe('All done for today.')
  })

  it('says a next one whose time has passed is still open', () => {
    expect(day([event('Walk', at('08:00'))]).line).toBe(
      'One to go. Walk from 8:00 AM is still open.',
    )
  })

  it('names an all-day next one without a time', () => {
    const water = event('Water', at('00:00'), { allDay: true, endAt: null })
    expect(day([water]).line).toBe('One to go. Next is Water.')
  })

  it('writes counts past twelve as digits', () => {
    const many = Array.from({ length: 13 }, (_, i) => done(`d${i}`, '08:00'))
    expect(day([...many, guitar]).line).toBe('13 down, one to go. Next is Guitar at 7:15 PM.')
  })

  it('looks back on a past day', () => {
    const date = '2027-01-04'
    const walk = event('Walk', at('08:00', date))
    const run = event('Run', at('09:00', date), { status: 'completed' })
    expect(day([walk, run], { date }).line).toBe('One of two done.')
    expect(day([walk], { date }).line).toBe('Not done that day.')
    expect(day([walk, walk], { date }).line).toBe('None of two done.')
    expect(day([run], { date }).line).toBe('All done that day.')
    expect(day([], { date }).line).toBe('No habits on this day.')
  })

  it('looks ahead on a future day', () => {
    const date = '2027-01-06'
    const walk = event('Walk', at('08:00', date))
    const run = event('Run', at('09:00', date), { status: 'completed' })
    expect(day([walk], { date }).line).toBe('One planned.')
    expect(day([walk, run], { date }).line).toBe('One of two done.')
  })
})

describe('what a screen reader says', () => {
  it('reads a step as one sentence, with its state, time and week', () => {
    const list = habits({ id: 's', weeklyTarget: 3, completedThisWeek: 1 })
    const result = day([stretch, { ...strength, seriesId: 's' }, guitar], { habits: list })
    expect(result.path.map(stepLabel)).toEqual([
      'Stretch, done at 7:20 AM',
      'Strength, next, 5:30 PM, 1 of 3 this week',
      'Guitar, 7:15 PM, 30 min',
    ])
  })

  it('says of a step whose time passed without an answer that it is not checked in', () => {
    const walk = event('Walk', at('06:00'), { seriesId: 's' })
    const list = habits({ id: 's', weeklyTarget: 3, completedThisWeek: 1 })
    const result = day([walk, strength], { habits: list })
    expect(result.path.map(stepLabel)).toEqual([
      'Walk, 6:00 AM, not checked in, 1 of 3 this week',
      'Strength, next, 5:30 PM',
    ])
  })

  it('says it also of the next step, when the time of that one has passed', () => {
    const walk = event('Walk', at('06:00'))
    const run = event('Run', at('07:00'))
    expect(day([walk]).path.map(stepLabel)).toEqual(['Walk, next, 6:00 AM, not checked in'])
    expect(day([walk, run]).path.map(stepLabel)).toEqual([
      'Walk, next, 6:00 AM, not checked in',
      'Run, 7:00 AM, not checked in',
    ])
  })

  it('reads a row of the rest of the day, and says when it is fixed', () => {
    const rows = day([
      event('Call', at('20:00'), { tracked: false, fixed: true }),
      event('Books', at('00:00'), { tracked: false, allDay: true }),
    ]).rest
    expect(rows.map(restLabel)).toEqual(['Books, all day', 'Call, 8:00 PM, fixed'])
  })
})

describe('datesWithEvents', () => {
  it('has every day an event touches, once', () => {
    const night = event('Movie', at('23:00'), { endAt: at('01:00', '2027-01-06') })
    const untilMidnight = event('Late', at('22:00', '2027-01-08'), {
      endAt: at('00:00', '2027-01-09'),
    })
    expect([...datesWithEvents([stretch, night, untilMidnight], 'UTC')].sort()).toEqual([
      '2027-01-05',
      '2027-01-06',
      '2027-01-08',
    ])
  })

  it('has the days between the first and the last', () => {
    const trip = event('Trip', at('10:00'), { endAt: at('10:00', '2027-01-08') })
    expect([...datesWithEvents([trip], 'UTC')]).toEqual([
      '2027-01-05',
      '2027-01-06',
      '2027-01-07',
      '2027-01-08',
    ])
  })
})

it('puts an all-day event made in another zone on its own day only', () => {
  // New York's January 5, stored as 00:00 to 23:59 there.
  const fair = event('Fair', at('05:00'), {
    tracked: false,
    allDay: true,
    endAt: at('04:59', '2027-01-06'),
  })
  const inChicago = (date: string) =>
    day([fair], { date, timeZone: 'America/Chicago' }).rest.map(({ event: { id } }) => id)
  expect(inChicago('2027-01-04')).toEqual([])
  expect(inChicago(TODAY)).toEqual(['Fair'])
  expect(datesWithEvents([fair], 'America/Chicago')).toEqual(new Set([TODAY]))
})
