import type { ApiFailure, ApiResult, CybondSource } from '@/data/source'
import { schemaErrors } from '@/api/testing'
import { deleteQuery, editRequest } from '@/pure/event-draft'
import type { EventChanges, EventDetail, Habit, ScheduleEvent } from '@/pure/types'

import { createDemoSource } from './demo-source'

/** A Tuesday, noon in Chicago. */
const NOW = new Date('2027-01-05T18:00:00.000Z')
const ID = '00000000-0000-4000-8000-0000000000aa'
const NOBODY = '00000000-0000-4000-8000-0000000000bb'
const STRETCH = 'Morning stretch'
const NEW = {
  id: ID,
  title: 'Water the plants',
  startAt: '2027-02-02T16:00:00.000Z',
  endAt: '2027-02-02T16:45:00.000Z',
}

let source: CybondSource

beforeEach(() => {
  source = createDemoSource({ now: () => NOW, timeZone: 'America/Chicago' })
})

function data<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.error.code}`)
  return result.data
}
async function failure(call: Promise<ApiResult<unknown>>): Promise<ApiFailure> {
  const result = await call
  if (result.ok) throw new Error('It was not refused')
  if (result.error.event !== undefined) {
    expect(schemaErrors('Event', result.error.event)).toEqual([])
  }
  return result.error
}
const refusal = (code: string) => ({ kind: 'refused', status: 409, code })

async function listed(title: string, from = '2027-01-03'): Promise<readonly ScheduleEvent[]> {
  const to = `${from.slice(0, 8)}${String(Number(from.slice(8)) + 6).padStart(2, '0')}`
  return data(await source.getSchedule({ from, to })).events.filter((e) => e.title === title)
}
const full = async (id: string): Promise<EventDetail> => data(await source.getEvent(id))
/** The first of that title on or after the day. */
async function find(title: string, day: string): Promise<EventDetail> {
  const found = [...(await listed(title)), ...(await listed(title, '2027-01-10'))]
  return full(found.find(({ localDate }) => localDate >= day)!.id)
}
const habit = async (id: string | null): Promise<Habit | undefined> =>
  data(await source.getHabits()).habits.find((one) => one.id === id)

const edit = (
  event: EventDetail,
  changes: EventChanges,
  scope: 'event' | 'series' = 'event',
  allowFixed = false,
) => source.editEvent(event.id, editRequest(event, changes, { scope, allowFixed }))
const remove = (event: EventDetail, scope: 'event' | 'series' = 'event', allowFixed = false) =>
  source.deleteEvent(event.id, deleteQuery(event, { scope, allowFixed }))
const checkIn = (event: EventDetail, answer: 'did' | 'didnt') =>
  source.saveCheckIn(event.id, { kind: 'day', answer, checkedInAt: NOW.toISOString() })

describe('making an event', () => {
  it('holds it, in any week', async () => {
    const answer = data(await source.createEvent({ ...NEW, location: ' Balcony ', color: 'teal' }))
    expect(schemaErrors('CreateEventResponse', answer)).toEqual([])
    expect(answer.event).toMatchObject({
      ...NEW,
      location: 'Balcony',
      description: null,
      color: 'teal',
      allDay: false,
      fixed: false,
      seriesId: null,
      status: 'pending',
    })
    expect(await listed(NEW.title, '2027-02-01')).toHaveLength(1)
    expect(await full(ID)).toEqual(answer.event)
  })

  it('makes one of the same request sent twice, and refuses another under its id', async () => {
    const { event } = data(await source.createEvent(NEW))
    expect(data(await source.createEvent({ ...NEW, location: '', fixed: false }))).toEqual({
      event,
    })
    expect(await failure(source.createEvent({ ...NEW, title: 'Other' }))).toEqual({
      ...refusal('already_exists'),
      event,
    })
    expect(await listed(NEW.title, '2027-02-01')).toHaveLength(1)
  })

  it.each([
    ['no id', { id: 'x' }],
    ['a blank title', { title: ' ' }],
    ['a long title', { title: 'x'.repeat(201) }],
    ['a long location', { location: 'x'.repeat(201) }],
    ['a long description', { description: 'x'.repeat(2001) }],
    ['a colour nobody knows', { color: 'mud' }],
    ['a time without milliseconds', { startAt: '2027-02-02T16:00:00Z' }],
    ['an end at its start', { endAt: NEW.startAt }],
  ])('does not read a request with %s', async (_, change) => {
    expect(await failure(source.createEvent({ ...NEW, ...change }))).toEqual({
      kind: 'refused',
      status: 400,
      code: 'invalid_request',
    })
  })
})

describe('changing one event', () => {
  it('changes what is sent and nothing else', async () => {
    const run = await find('Grocery run', '2027-01-05')
    const changes = { title: 'Market', location: ' Square ', startAt: '2027-01-12T18:00:00.000Z' }
    const answer = data(await edit(run, { ...changes, endAt: '2027-01-12T19:00:00.000Z' }))
    expect(schemaErrors('EditEventResponse', answer)).toEqual([])
    expect(answer).toEqual({
      outcome: 'saved',
      event: { ...run, ...changes, endAt: '2027-01-12T19:00:00.000Z', location: 'Square' },
    })
    expect(await listed('Grocery run')).toEqual([])
    expect(await listed('Market', '2027-01-10')).toHaveLength(1)
  })

  it('leaves the rest of a series alone', async () => {
    const session = await find(STRETCH, '2027-01-06')
    data(await edit(session, { title: 'Long stretch' }))
    expect(await listed(STRETCH)).toHaveLength(6)
    expect((await habit(session.seriesId))?.title).toBe(STRETCH)
  })

  it('answers unchanged when it is so already, whatever time was seen', async () => {
    const run = await find('Grocery run', '2027-01-05')
    const changes = { startAt: '2027-01-05T19:00:00.000Z', endAt: '2027-01-05T20:00:00.000Z' }
    const first = data(await edit(run, changes))
    expect(data(await edit(run, changes))).toEqual({ outcome: 'unchanged', event: first.event })
    expect(data(await edit(first.event, { title: 'Grocery run' })).outcome).toBe('unchanged')
  })

  it('writes nothing over a time that is not the one seen', async () => {
    const run = await find('Grocery run', '2027-01-05')
    const { event } = data(await edit(run, { endAt: '2027-01-05T19:30:00.000Z' }))
    expect(await failure(edit(run, { title: 'Market' }))).toEqual({
      ...refusal('event_changed'),
      event,
    })
    expect(await full(run.id)).toEqual(event)
  })

  it('changes a fixed event only after a yes, but opens its lock without one', async () => {
    const dentist = await find('Dentist', '2027-01-05')
    expect(await failure(edit(dentist, { title: 'Doctor' }))).toEqual(refusal('event_fixed'))
    expect(await failure(edit(dentist, { fixed: false, title: 'Doctor' }))).toEqual(
      refusal('event_fixed'),
    )
    expect(data(await edit(dentist, { title: 'Doctor' }, 'event', true)).event).toMatchObject({
      title: 'Doctor',
      fixed: true,
    })
    expect(data(await edit(dentist, { fixed: false })).event.fixed).toBe(false)
  })

  it('draws its own colour over that of its calendar, and that one again without it', async () => {
    const dentist = await find('Dentist', '2027-01-05')
    const red = data(await edit(dentist, { color: 'red' }, 'event', true)).event
    expect(red).toMatchObject({ color: 'red', colorHex: null })
    expect(await full(dentist.id)).toEqual(red)
    expect((await listed('Dentist'))[0]).toMatchObject({ color: 'red', colorHex: null })
    expect(data(await edit(red, { color: null }, 'event', true)).event).toEqual(dentist)
  })

  it('gives an event without an end one, and needs it to move', async () => {
    const call = await find('Call a friend', '2027-01-05')
    expect(call.endAt).toBeNull()
    const startAt = '2027-01-07T21:00:00.000Z'
    expect((await failure(edit(call, { startAt }))).code).toBe('invalid_request')
    data(await edit(call, { title: 'Call Kim' }))
    const endAt = '2027-01-07T22:00:00.000Z'
    expect(data(await edit(call, { startAt, endAt })).event).toMatchObject({ startAt, endAt })
  })

  it('refuses what the server refuses', async () => {
    const run = await find('Grocery run', '2027-01-05')
    expect((await failure(edit(run, {}))).code).toBe('invalid_request')
    expect((await failure(edit(run, { endAt: run.startAt! }))).code).toBe('invalid_request')
    expect((await failure(edit(run, { title: '' }))).code).toBe('invalid_request')
    expect((await failure(edit({ ...run, id: NOBODY }, { title: 'x' }))).code).toBe('not_found')
    expect((await failure(edit({ ...run, seriesId: NOBODY }, { title: 'x' }, 'series'))).code).toBe(
      'not_in_series',
    )
  })
})

describe('changing all in a series', () => {
  it('changes the upcoming ones and the habit, and nothing that is past', async () => {
    const session = await find(STRETCH, '2027-01-06')
    const answer = data(await edit(session, { title: 'Stretch', color: 'lime' }, 'series'))
    expect(answer).toEqual({
      outcome: 'saved',
      event: { ...session, title: 'Stretch', color: 'lime' },
    })
    expect((await listed('Stretch')).map(({ localDate }) => localDate)).toEqual([
      '2027-01-06',
      '2027-01-07',
      '2027-01-08',
      '2027-01-09',
    ])
    expect(await listed('Stretch', '2027-01-10')).toHaveLength(3)
    expect(await listed(STRETCH)).toHaveLength(3)
    expect((await habit(session.seriesId))?.title).toBe('Stretch')
    expect(data(await edit(session, { title: 'Stretch' }, 'series')).outcome).toBe('unchanged')
  })

  it('moves them by the same shift, and each keeps its own length', async () => {
    const [first, second] = [await find(STRETCH, '2027-01-06'), await find(STRETCH, '2027-01-07')]
    // The second takes an hour.
    data(await edit(second, { endAt: '2027-01-07T14:00:00.000Z' }))
    const moved = { startAt: '2027-01-06T14:30:00.000Z', endAt: '2027-01-06T14:50:00.000Z' }
    expect(data(await edit(first, moved, 'series')).event).toMatchObject(moved)
    expect(await full(second.id)).toMatchObject({
      startAt: '2027-01-07T14:30:00.000Z',
      endAt: '2027-01-07T15:30:00.000Z',
    })
    expect((await habit(first.seriesId))?.pattern).toBe('Every day at 8:30 AM')
  })

  it('gives them all a new length, and a day of their own', async () => {
    const first = await find(STRETCH, '2027-01-06')
    data(await edit(first, { endAt: '2027-01-06T13:30:00.000Z' }, 'series'))
    const second = await find(STRETCH, '2027-01-07')
    expect(second.endAt).toBe('2027-01-07T13:30:00.000Z')
    const day = {
      startAt: '2027-01-06T06:00:00.000Z',
      endAt: '2027-01-07T05:59:00.000Z',
      allDay: true,
    }
    data(await edit(await full(first.id), day, 'series'))
    expect(await full(second.id)).toMatchObject({
      startAt: '2027-01-07T06:00:00.000Z',
      endAt: '2027-01-08T05:59:00.000Z',
      allDay: true,
    })
    expect((await habit(first.seriesId))?.pattern).toBe('Every day')
  })

  it('moves past another fixed one only after a yes, and leaves that one', async () => {
    const [first, second] = [await find(STRETCH, '2027-01-06'), await find(STRETCH, '2027-01-07')]
    data(await edit(second, { fixed: true }))
    const moved = { startAt: '2027-01-06T14:00:00.000Z', endAt: '2027-01-06T14:20:00.000Z' }
    expect(await failure(edit(first, moved, 'series'))).toEqual(refusal('series_has_fixed'))
    expect(data(await edit(first, { title: 'Stretch' }, 'series')).outcome).toBe('saved')
    // A yes about an event that is not fixed says nothing about the others.
    expect(await failure(edit(await full(first.id), moved, 'series', true))).toEqual(
      refusal('series_has_fixed'),
    )
    data(await edit(await full(first.id), { fixed: true }))
    data(await edit(await full(first.id), moved, 'series', true))
    expect(await full(second.id)).toEqual({ ...second, fixed: true, title: 'Stretch' })
    expect((await find('Stretch', '2027-01-08')).startAt).toBe('2027-01-08T14:00:00.000Z')
  })

  it('locks the whole series, which then moves as one', async () => {
    const first = await find(STRETCH, '2027-01-06')
    data(await edit(first, { fixed: true }, 'series'))
    const second = await find(STRETCH, '2027-01-07')
    expect(second.fixed).toBe(true)
    const moved = { startAt: '2027-01-06T14:00:00.000Z', endAt: '2027-01-06T14:20:00.000Z' }
    expect(await failure(edit(await full(first.id), moved, 'series'))).toEqual(
      refusal('event_fixed'),
    )
    data(await edit(await full(first.id), moved, 'series', true))
    expect((await full(second.id)).startAt).toBe('2027-01-07T14:00:00.000Z')
  })

  it('says so when the event is in another series by now', async () => {
    const first = await find(STRETCH, '2027-01-06')
    const seen = { ...first, seriesId: NOBODY }
    const changed = { ...refusal('event_changed'), event: first }
    expect(await failure(edit(seen, { title: 'x' }, 'series'))).toEqual(changed)
    expect(await failure(remove(seen, 'series'))).toEqual(changed)
  })
})

describe('a series moved into the hour the clocks show twice', () => {
  it('keeps the length of the session there', async () => {
    source = createDemoSource({
      now: () => new Date('2027-11-02T18:00:00.000Z'),
      timeZone: 'America/Chicago',
    })
    const week = async (): Promise<readonly ScheduleEvent[]> => {
      const answer = data(await source.getSchedule({ from: '2027-11-03', to: '2027-11-09' }))
      return answer.events.filter(({ title }) => title === STRETCH)
    }
    const first = await full((await week())[0]!.id)
    // 1:50 AM, twenty minutes long, as every session of it.
    const moved = { startAt: '2027-11-03T06:50:00.000Z', endAt: '2027-11-03T07:10:00.000Z' }
    data(await edit(first, moved, 'series'))

    const twice = (await week()).find(({ localDate }) => localDate === '2027-11-07')!
    expect(twice).toMatchObject({
      startAt: '2027-11-07T06:50:00.000Z',
      endAt: '2027-11-07T07:10:00.000Z',
    })
  })
})

describe('deleting', () => {
  it('takes one event away for good', async () => {
    const run = await find('Grocery run', '2027-01-05')
    const answer = data(await remove(run))
    expect(schemaErrors('DeleteEventResponse', answer)).toEqual([])
    expect(await listed('Grocery run')).toEqual([])
    expect((await failure(source.getEvent(run.id))).code).toBe('not_found')
    expect((await failure(remove(run))).code).toBe('not_found')
    expect((await failure(remove({ ...run, id: 'x' }, 'series'))).code).toBe('not_found')
  })

  it('takes a fixed one only after a yes', async () => {
    const dentist = await find('Dentist', '2027-01-05')
    expect(await failure(remove(dentist))).toEqual(refusal('event_fixed'))
    expect(data(await remove(dentist, 'event', true))).toEqual({ outcome: 'deleted' })
  })

  it('takes the upcoming ones of a series, and keeps the rest as single events', async () => {
    const [first, second, third] = [
      await find(STRETCH, '2027-01-06'),
      await find(STRETCH, '2027-01-07'),
      await find(STRETCH, '2027-01-08'),
    ]
    data(await edit(second, { fixed: true }))
    data(await checkIn(third, 'didnt'))

    const preview = data(await source.getSeriesDeletePreview(first.id))
    expect(schemaErrors('SeriesDeletePreview', preview)).toEqual([])
    expect(preview).toEqual({
      seriesId: first.seriesId,
      title: STRETCH,
      fixed: false,
      keptSessions: 2,
      keptAddedEvents: 0,
    })

    data(await remove(first, 'series'))
    const left = await listed(STRETCH)
    expect(left.map(({ localDate }) => localDate)).toEqual([
      '2027-01-03',
      '2027-01-04',
      '2027-01-05',
      '2027-01-07',
      '2027-01-08',
    ])
    expect(left.every(({ seriesId, tracked }) => seriesId === null && !tracked)).toBe(true)
    expect(await habit(first.seriesId)).toBeUndefined()
    expect(await failure(remove(third, 'series'))).toEqual(refusal('not_in_series'))
    expect(await failure(source.getSeriesDeletePreview(third.id))).toEqual(refusal('not_in_series'))
  })

  it('takes all of a fixed series, after a yes', async () => {
    const first = await find(STRETCH, '2027-01-06')
    data(await edit(first, { fixed: true }, 'series'))
    const fixed = await full(first.id)
    expect(data(await source.getSeriesDeletePreview(first.id))).toMatchObject({
      fixed: true,
      keptSessions: 0,
    })
    expect(await failure(remove(fixed, 'series'))).toEqual(refusal('event_fixed'))
    data(await remove(fixed, 'series', true))
    expect(await listed(STRETCH, '2027-01-10')).toEqual([])
  })

  it('has no preview of an event that is not there', async () => {
    expect((await failure(source.getSeriesDeletePreview(NOBODY))).code).toBe('not_found')
  })
})

describe('the time of a reminder', () => {
  it('stays through an edit, of one event and of a series', async () => {
    const dentist = await find('Dentist', '2027-01-05')
    const moved = data(await edit(dentist, { title: 'Doctor' }, 'event', true))
    expect(moved.event.remindMinutesBefore).toBe(60)

    const session = await find('Strength at home', '2027-01-05')
    data(await edit(session, { title: 'Strength' }, 'series'))
    const leads = (await listed('Strength')).map((event) => event.remindMinutesBefore)
    expect(leads.length).toBeGreaterThan(1)
    expect(new Set(leads)).toEqual(new Set([10]))
  })

  it('stays through a check-in, and when the series goes', async () => {
    const session = await find('Strength at home', '2027-01-05')
    data(await checkIn(session, 'did'))
    expect((await full(session.id)).remindMinutesBefore).toBe(10)

    data(await remove(session, 'series'))
    expect((await full(session.id)).remindMinutesBefore).toBe(10)
  })

  it('is none for a new event', async () => {
    const { event } = data(await source.createEvent(NEW))
    expect(event.remindMinutesBefore).toBeNull()
  })
})
