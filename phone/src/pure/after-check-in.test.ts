import { afterCheckIn, type AfterCheckInInput } from './after-check-in'
import type { Habits, ScheduleEvent } from './types'

/** A Tuesday; the habits' week runs from Sunday the 3rd to Saturday the 9th. */
const at = (time: string, date = '2027-01-05'): string => `${date}T${time}:00.000Z`

function event(id: string, startAt: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent {
  return {
    id,
    title: `Event ${id}`,
    startAt,
    endAt: new Date(Date.parse(startAt) + 30 * 60_000).toISOString(),
    localDate: startAt.slice(0, 10),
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

const row = event('row', at('17:30'), { seriesId: 'rowing', status: 'completed' })

function habits(over: Partial<Habits['habits'][number]> = {}): Habits {
  return {
    timeZone: 'UTC',
    weekStart: '2027-01-03',
    weekEnd: '2027-01-09',
    habits: [
      {
        id: 'rowing',
        title: 'Rowing',
        pattern: 'Now and then',
        weeklyTarget: 3,
        completedThisWeek: 2,
        nextStartAt: null,
        ...over,
      },
    ],
  }
}

function after(over: Partial<AfterCheckInInput> = {}): ReturnType<typeof afterCheckIn> {
  return afterCheckIn({
    event: row,
    events: [row],
    habits: habits(),
    nowMs: Date.parse(at('18:10')),
    timeZone: 'UTC',
    use24h: false,
    ...over,
  })
}

const inSeries = (id: string, startAt: string, over: Partial<ScheduleEvent> = {}): ScheduleEvent =>
  event(id, startAt, { seriesId: 'rowing', ...over })

describe('the count of the week', () => {
  it("is the habit's", () => {
    expect(after().progress).toEqual({ text: '2 of 3 this week', segments: 3, filled: 2 })
  })

  it('is left out before the habits are loaded, and for an event outside the loaded week', () => {
    expect(after({ habits: null }).progress).toBeNull()
    expect(after({ events: [] }).progress).toBeNull()
    expect(after({ event: { ...row, startAt: null } }).progress).toBeNull()
  })
})

describe('the next one of the habit', () => {
  it.each([
    ['later today at 9:00 PM', at('21:00'), 'Tue'],
    ['tomorrow at 5:30 PM', at('17:30', '2027-01-06'), 'Wed'],
    ['on Thursday at 5:30 PM', at('17:30', '2027-01-07'), 'Thu'],
  ])('is %s', (text, startAt, day) => {
    expect(after({ events: [row, inSeries('b', startAt)] }).again).toEqual({
      text: `One more fits ${text}.`,
      day,
    })
  })

  it('is "one more" only when that one makes the week full', () => {
    const events = [row, inSeries('b', at('17:30', '2027-01-07'))]
    const textFor = (over: Parameters<typeof habits>[0]): string | undefined =>
      after({ events, habits: habits(over) }).again?.text
    const plain = 'The next one is on Thursday at 5:30 PM.'
    expect(textFor({ completedThisWeek: 1 })).toBe(plain)
    expect(textFor({ completedThisWeek: 3 })).toBe(plain)
    expect(textFor({ weeklyTarget: null })).toBe(plain)
  })

  it('has no time when it takes the whole day', () => {
    const allDay = inSeries('b', at('00:00', '2027-01-07'), { allDay: true })
    expect(after({ events: [row, allDay] }).again?.text).toBe('One more fits on Thursday.')
  })

  it('skips the answered, the past, the one just checked in early, and other habits', () => {
    const events = [
      row,
      inSeries('missed', at('07:00')),
      inSeries('ticked', at('20:00'), { status: 'completed' }),
      inSeries('not-done', at('20:30'), {
        checkIn: { kind: 'day', answer: 'didnt', note: null, checkedInAt: at('09:00') },
      }),
      event('other', at('21:00')),
      inSeries('b', at('17:30', '2027-01-08')),
    ]
    expect(after({ events }).again?.day).toBe('Fri')
    // Checked in the day before it starts.
    const early = inSeries('early', at('17:30', '2027-01-06'), { status: 'completed' })
    expect(after({ event: early, events: [early] }).again).toBeNull()
  })

  it("comes from the habit when it is after the week, with its date once a weekday isn't enough", () => {
    const soon = habits({ nextStartAt: at('17:30', '2027-01-10') })
    expect(after({ habits: soon }).again).toEqual({
      text: 'The next one is on Sunday at 5:30 PM.',
      // No open circle of this week is it.
      day: null,
    })
    const late = habits({ nextStartAt: at('17:30', '2027-01-12') })
    expect(after({ habits: late }).again?.text).toBe(
      'The next one is on Tuesday, Jan 12 at 5:30 PM.',
    )
  })

  it("doesn't take the habit's word for this week, whose events are all here", () => {
    expect(after({ habits: habits({ nextStartAt: row.startAt }) }).again).toBeNull()
  })

  it('is never the one that was just checked in, in a later week either', () => {
    const early = event('early', at('17:30', '2027-01-12'), {
      seriesId: 'rowing',
      status: 'completed',
    })
    const next = habits({ nextStartAt: '2027-01-12T17:30:00Z' })
    expect(after({ event: early, habits: next }).again).toBeNull()
  })

  it('is nothing for an event without a habit', () => {
    const alone = event('alone', at('17:30'))
    expect(after({ event: alone, events: [alone, event('b', at('20:00'))] }).again).toBeNull()
  })
})

describe('what is next today', () => {
  it('is the next open habit, whichever it is', () => {
    const events = [
      row,
      event('missed', at('07:00')),
      event('plain', at('18:30'), { tracked: false }),
      event('read', at('19:15')),
      event('later', at('21:00')),
    ]
    expect(after({ events }).next).toEqual({
      title: 'Event read',
      timeText: '7:15 PM',
      icon: 'circle',
    })
    expect(after({ events, use24h: true }).next?.timeText).toBe('19:15')
  })

  it('says all day for one that has no time', () => {
    const allDay = event('water', at('00:00'), { allDay: true, endAt: at('23:59') })
    expect(after({ events: [row, allDay] }).next?.timeText).toBe('All day')
  })

  it('is nothing when only a missed one is left', () => {
    expect(after({ events: [row, event('missed', at('07:00'))] }).next).toBeNull()
  })
})
