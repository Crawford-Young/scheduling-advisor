import { agendaOpening, agendaSections, type AgendaSection } from './calendar-agenda'
import { partsByDay } from './calendar-parts'
import type { Habits, ScheduleEvent } from './types'

const TODAY = '2027-01-05'
const TOMORROW = '2027-01-06'
const DATES = [TODAY, TOMORROW, '2027-01-07', '2027-01-08']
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

const HABITS: Habits = {
  timeZone: 'UTC',
  weekStart: '2027-01-03',
  weekEnd: '2027-01-09',
  habits: [
    {
      id: 'series',
      title: 'Sketching',
      pattern: 'Daily',
      weeklyTarget: 3,
      completedThisWeek: 1,
      nextStartAt: null,
    },
  ],
}

function sections(events: ScheduleEvent[], habits: Habits | null = null): AgendaSection[] {
  return agendaSections(partsByDay(events, DATES, 'UTC'), {
    today: TODAY,
    timeZone: 'UTC',
    use24h: false,
    habits,
  })
}

it('has a section for each day with events, and leaves the others out', () => {
  const found = sections([
    event('d', at('09:00', '2027-01-08'), null),
    event('b', at('09:00', TOMORROW), null),
    event('a', at('09:00'), null),
  ])
  expect(found.map(({ date, title, subtitle }) => [date, title, subtitle])).toEqual([
    [TODAY, 'Today', 'Tuesday, Jan 5'],
    [TOMORROW, 'Tomorrow', 'Wednesday, Jan 6'],
    ['2027-01-08', 'Friday', 'Jan 8'],
  ])
  expect(sections([])).toEqual([])
})

it('puts all-day events first, then goes by time', () => {
  const [day] = sections([
    event('late', at('20:00'), at('21:00')),
    event('early', at('08:00'), at('09:00')),
    event('fair', at('00:00'), at('23:59'), { allDay: true }),
  ])
  expect(day!.data.map((row) => [row.part.event.id, row.time])).toEqual([
    ['fair', 'All day'],
    ['early', '8:00 AM'],
    ['late', '8:00 PM'],
  ])
})

it('gives the length, the place and the week of a habit', () => {
  const sketch = event('Sketching', at('17:30'), at('19:00'), {
    tracked: true,
    seriesId: 'series',
    location: 'Studio',
  })
  expect(sections([sketch], HABITS)[0]!.data[0]).toMatchObject({
    time: '5:30 PM',
    detail: '1 hr 30 min, Studio, 1 of 3 this week',
    label: 'Sketching, 5:30 PM, 1 hr 30 min, Studio, 1 of 3 this week',
  })
  expect(sections([sketch])[0]!.data[0]!.detail).toBe('1 hr 30 min, Studio')
})

it('has no detail when there is nothing to say, and names a fixed one', () => {
  const [day] = sections([event('Haircut', at('17:30'), null, { fixed: true })])
  expect(day!.data[0]).toMatchObject({ detail: '', label: 'Haircut, 5:30 PM, fixed' })
})

it('says on the next day until when an event runs', () => {
  const [first, second] = sections([event('film', at('22:30'), at('00:30', TOMORROW))])
  expect(first!.data[0]).toMatchObject({ time: '10:30 PM', detail: '2 hr' })
  expect(second!.data[0]).toMatchObject({ time: 'Until 12:30 AM', detail: '' })
})

it('gives each row of an event over several days its own key', () => {
  const [first, second] = sections([event('film', at('22:30'), at('00:30', TOMORROW))])
  expect(first!.data[0]!.key).not.toBe(second!.data[0]!.key)
})

describe('agendaOpening', () => {
  const NOW = Date.parse(at('16:52'))
  const fair = event('fair', at('00:00'), at('23:59'), { allDay: true })
  const lunch = event('lunch', at('12:00'), at('13:00'))
  const swim = event('swim', at('16:30'), at('17:30'))
  const next = event('next', at('09:00', TOMORROW), null)
  const open = (...events: ScheduleEvent[]): object =>
    agendaOpening(sections(events), TODAY, NOW, TODAY)

  it("is today's first event that is not over", () => {
    expect(open(fair, lunch, swim, next)).toEqual({ section: 0, row: 2 })
    expect(open(event('call', at('16:52'), null), next)).toEqual({ section: 0, row: 0 })
  })

  it('takes an event without an end to run as long as its block is drawn', () => {
    // 24 minutes: 16:30 runs until 16:54, 16:20 ran until 16:44.
    expect(open(lunch, event('walk', at('16:30'), null), next)).toEqual({ section: 0, row: 1 })
    expect(open(lunch, event('walk', at('16:20'), null), next)).toEqual({ section: 1, row: 0 })
  })

  it('is the top when another date than today was picked', () => {
    expect(agendaOpening(sections([lunch, swim]), TODAY, NOW, '2027-01-04')).toEqual({
      section: 0,
      row: 0,
    })
  })

  it('is the next day once today is over', () => {
    expect(open(lunch, next)).toEqual({ section: 1, row: 0 })
  })

  it('is the top when nothing is left, or today is not on show', () => {
    expect(open(lunch)).toEqual({ section: 0, row: 0 })
    expect(open(next)).toEqual({ section: 0, row: 0 })
    expect(agendaOpening(sections([lunch, next]), '2027-02-01', NOW, '2027-02-01')).toEqual({
      section: 0,
      row: 0,
    })
  })
})
