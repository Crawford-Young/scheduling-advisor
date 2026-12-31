import { at, makeEvent } from '@/features/calendar/testing'
import type { ScheduleEvent } from '@/pure/types'

import type { SetReminder } from './phone-notifications'
import { changesFor, MOST_AT_ONCE, type LoadedWeek, type ReminderInput } from './plan'

const NOW = Date.parse(at('08:00'))
const MINUTE_MS = 60_000
/** Tuesday 5 January 2027 is in it. */
const WEEK: LoadedWeek = {
  timeZone: 'Etc/UTC',
  to: '2027-01-09',
  truncated: false,
  events: [],
}

const event = (over: Partial<ScheduleEvent> = {}): ScheduleEvent =>
  makeEvent('a', at('17:30'), at('18:00'), { title: 'Stretch', remindMinutesBefore: 10, ...over })

function input(events: readonly ScheduleEvent[], over: Partial<ReminderInput> = {}): ReminderInput {
  const weeks = [{ ...WEEK, events }]
  return { weeks, events, nowMs: NOW, timeZone: 'Etc/UTC', use24h: false, ...over }
}

const planned = (events: readonly ScheduleEvent[], over: Partial<ReminderInput> = {}) =>
  changesFor(input(events, over), []).set

const reminder = (over: Partial<SetReminder> = {}): SetReminder => ({
  eventId: 'a',
  startAt: at('17:30'),
  fireAtMs: Date.parse(at('17:20')),
  title: 'Stretch',
  body: 'Starts at 5:30 PM',
  ...over,
})

describe('what gets a reminder', () => {
  it('is a coming event with a lead time', () => {
    expect(planned([event()])).toEqual([reminder()])
  })

  it('is one with no lead, at its start', () => {
    expect(planned([event({ remindMinutesBefore: 0 })])).toEqual([
      reminder({ fireAtMs: Date.parse(at('17:30')), body: 'Starting now' }),
    ])
  })

  it.each<[string, Partial<ScheduleEvent>]>([
    ['an all-day event', { allDay: true }],
    ['a completed one', { status: 'completed' }],
    [
      'one with a check-in',
      { checkIn: { kind: 'day', answer: 'didnt', note: null, checkedInAt: at('07:00') } },
    ],
    ['one without a reminder', { remindMinutesBefore: null }],
    ['one the server says nothing about', { remindMinutesBefore: undefined }],
    ['one whose moment is now', { startAt: at('08:10') }],
    ['one whose moment has passed', { startAt: at('08:05') }],
  ])('is not %s', (_what, over) => {
    expect(planned([event(over)])).toEqual([])
  })

  it('writes the time as the person reads it, where the phone is', () => {
    const [first] = planned([event()], { use24h: true, timeZone: 'Europe/Berlin' })
    expect(first!.body).toBe('Starts at 18:30')
  })

  it('says the title and the time, and nothing else about the event', () => {
    const secret = { location: 'Room 5', description: 'Made-up notes', plan: null, color: 'red' }
    expect(planned([{ ...event(), ...secret }])).toEqual([reminder()])
  })
})

describe('what changes', () => {
  const changes = (
    events: readonly ScheduleEvent[],
    set: readonly SetReminder[],
    over: Partial<ReminderInput> = {},
  ) => changesFor(input(events, over), set)
  const NOTHING = { set: [], remove: [] }

  it('is nothing when all is set as it should be', () => {
    expect(changes([event()], [reminder()])).toEqual(NOTHING)
  })

  it.each<[string, Partial<ScheduleEvent>]>([
    ['the title', { title: 'Long stretch' }],
    ['the lead', { remindMinutesBefore: 20 }],
    ['the start', { startAt: at('18:30') }],
    [
      'the start and the lead, with the same moment',
      { startAt: at('17:40'), remindMinutesBefore: 20 },
    ],
  ])('is the reminder whose event changed %s', (_what, over) => {
    const { set, remove } = changes([event(over)], [reminder()])
    expect(set).toHaveLength(1)
    expect(remove).toEqual([])
  })

  it('is all of them when they are to be set again', () => {
    const events = [event()]
    expect(changesFor(input(events, { again: true }), [reminder()])).toEqual({
      set: [reminder()],
      remove: [],
    })
  })

  it('leaves one alone that is right and comes in a moment, also then', () => {
    const { fireAtMs } = reminder()
    const again = { again: true, nowMs: fireAtMs - 5000 }
    expect(changesFor(input([event()], again), [reminder()])).toEqual(NOTHING)
    expect(changesFor(input([event({ title: 'Other' })], again), [reminder()]).set).toHaveLength(1)
  })

  it('is the one whose text changed with the clock', () => {
    expect(changes([event()], [reminder()], { use24h: true }).set).toEqual([
      reminder({ body: 'Starts at 17:30' }),
    ])
  })

  it('removes one whose event is gone from its week, or needs none now', () => {
    const removed = { set: [], remove: ['a'] }
    expect(changes([], [reminder()])).toEqual(removed)
    expect(changes([event({ remindMinutesBefore: null })], [reminder()])).toEqual(removed)
    expect(changes([event({ status: 'completed' })], [reminder()])).toEqual(removed)
  })

  it('removes one whose event moved from a week that is not loaded and needs none now', () => {
    const later = reminder({ startAt: '2027-01-20T17:30:00.000Z', fireAtMs: NOW + 9e8 })
    expect(changes([event({ remindMinutesBefore: null })], [later]).remove).toEqual(['a'])
  })

  it('keeps one of a day that no loaded week has', () => {
    const next = reminder({
      startAt: '2027-01-10T17:30:00.000Z',
      fireAtMs: Date.parse('2027-01-10T17:20:00.000Z'),
    })
    expect(changes([], [next])).toEqual(NOTHING)
    expect(changes([], [next], { weeks: [] })).toEqual(NOTHING)
    const both = [WEEK, { ...WEEK, to: '2027-01-16' }]
    expect(changes([], [next], { weeks: both }).remove).toEqual(['a'])
  })

  it('reads the day of a reminder in the zone of the week', () => {
    // Sunday in UTC, still Saturday in New York.
    const late = reminder({ startAt: '2027-01-10T02:00:00.000Z', fireAtMs: NOW + 9e7 })
    const weeks = [{ ...WEEK, timeZone: 'America/New_York' }]
    expect(changes([], [late])).toEqual(NOTHING)
    expect(changes([], [late], { weeks }).remove).toEqual(['a'])
  })

  it('takes a week cut short to end where its last event starts', () => {
    const last = event({ id: 'last', startAt: at('17:30'), remindMinutesBefore: null })
    const first = event({ id: 'first', startAt: at('09:00'), remindMinutesBefore: null })
    const weeks = [{ ...WEEK, truncated: true, events: [last, first] }]
    const before = reminder({ eventId: 'before', startAt: at('17:29') })
    const same = reminder({ eventId: 'same' })
    expect(changesFor(input([last, first], { weeks }), [before, same])).toEqual({
      set: [],
      remove: ['before'],
    })
    const empty = [{ ...WEEK, truncated: true }]
    expect(changes([], [reminder()], { weeks: empty })).toEqual(NOTHING)
  })

  it('leaves one as it is when the server says nothing about reminders', () => {
    const silent = event({ remindMinutesBefore: undefined, title: 'Other' })
    expect(changes([silent], [reminder()])).toEqual(NOTHING)
    expect(changes([{ ...silent, status: 'completed' }], [reminder()]).remove).toEqual(['a'])
  })

  it('leaves one alone that the phone is about to show, unless its event changed', () => {
    const nowMs = Date.parse(at('17:20')) + 1
    expect(changes([event()], [reminder()], { nowMs })).toEqual(NOTHING)
    const moved = event({ startAt: at('17:25') })
    expect(changes([moved], [reminder()], { nowMs }).remove).toEqual(['a'])
  })
})

describe('with more than the phone keeps', () => {
  const many = (count: number): ScheduleEvent[] =>
    Array.from({ length: count }, (_, index) =>
      event({ id: `e${index}`, startAt: new Date(NOW + (index + 20) * MINUTE_MS).toISOString() }),
    )

  it('sets the soonest', () => {
    const set = planned(many(MOST_AT_ONCE + 2).reverse())
    expect(set.map(({ eventId }) => eventId)).toEqual(many(MOST_AT_ONCE).map(({ id }) => id))
  })

  it('removes the last one when a sooner one comes, wherever it is', () => {
    const next = (day: number) =>
      reminder({
        eventId: `next${day}`,
        startAt: `2027-01-${day}T17:30:00.000Z`,
        fireAtMs: Date.parse(`2027-01-${day}T17:20:00.000Z`),
      })
    const { set, remove } = changesFor(input(many(MOST_AT_ONCE - 1)), [next(11), next(10)])
    expect(set).toHaveLength(MOST_AT_ONCE - 1)
    expect(remove).toEqual(['next11'])
  })

  it('chooses the same ones each time among those of one moment', () => {
    const same = many(MOST_AT_ONCE + 1).map((one) => ({ ...one, startAt: at('17:30') }))
    const ids = (events: readonly ScheduleEvent[]) => planned(events).map(({ eventId }) => eventId)
    expect(ids([...same].reverse())).toEqual(ids(same))
  })
})
