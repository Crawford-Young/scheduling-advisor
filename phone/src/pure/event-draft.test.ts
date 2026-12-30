import {
  asksFirst,
  changesOf,
  createRequest,
  deleteQuery,
  draftOf,
  draftProblems,
  editRequest,
  newDraft,
  problemText,
  type DraftProblem,
  type EditedEvent,
} from './event-draft'
import { allDayOn, movedBy } from './event-times'

const CHICAGO = 'America/Chicago'
const ID = '00000000-0000-4000-8000-000000000001'
const SERIES = '00000000-0000-4000-8000-000000000002'
const slot = { day: '2027-01-05', minute: 600 }

const event: EditedEvent = {
  title: 'Water the plants',
  startAt: '2027-01-05T16:00:00.000Z',
  endAt: '2027-01-05T16:45:00.000Z',
  allDay: false,
  location: 'Balcony',
  description: 'Two cans',
  color: 'teal',
  fixed: false,
  seriesId: null,
}
const draft = draftOf(event)

describe('a draft', () => {
  it('starts empty, 45 minutes long', () => {
    expect(newDraft({ ...slot, timeZone: CHICAGO })).toEqual({
      title: '',
      startAt: '2027-01-05T16:00:00.000Z',
      endAt: '2027-01-05T16:45:00.000Z',
      allDay: false,
      location: '',
      description: '',
      color: null,
      fixed: false,
    })
  })

  it('can start as an all-day event, or with another length', () => {
    expect(newDraft({ ...slot, timeZone: CHICAGO, allDay: true })).toMatchObject(
      allDayOn(slot.day, slot.day, CHICAGO),
    )
    expect(newDraft({ ...slot, timeZone: CHICAGO, minutes: 90 }).endAt).toBe(
      '2027-01-05T17:30:00.000Z',
    )
  })

  it('takes what an event has, with empty text for what it lacks', () => {
    expect(draft).toEqual({
      title: 'Water the plants',
      startAt: event.startAt,
      endAt: event.endAt,
      allDay: false,
      location: 'Balcony',
      description: 'Two cans',
      color: 'teal',
      fixed: false,
    })
    // The list of events leaves the description out.
    const { description, ...listed } = event
    expect(description).toBeDefined()
    expect(draftOf({ ...listed, location: null })).toMatchObject({ location: '', description: '' })
    expect(draftOf({ ...event, description: null }).description).toBe('')
  })
})

describe('changesOf', () => {
  it('is null when nothing changed', () => {
    expect(changesOf(event, draft)).toBeNull()
    expect(changesOf(event, { ...draft, location: ' Balcony ', description: 'Two cans\n' })).toBe(
      null,
    )
    const bare = { ...event, location: null, description: null }
    expect(changesOf(bare, { ...draftOf(bare), location: '  ', description: ' ' })).toBeNull()
  })

  it('does not count the same instant written in another way', () => {
    expect(changesOf(event, { ...draft, startAt: '2027-01-05T16:00:00Z' })).toBeNull()
  })

  it('has every field that changed, and no other', () => {
    expect(changesOf(event, { ...draft, title: 'Water all plants ' })).toEqual({
      title: 'Water all plants ',
    })
    const all = {
      title: 'Trip',
      startAt: '2027-01-06T06:00:00.000Z',
      endAt: '2027-01-07T05:59:00.000Z',
      allDay: true,
      location: ' Lake ',
      description: ' Pack a hat ',
      color: null,
      fixed: true,
    }
    expect(changesOf(event, all)).toEqual({ ...all, location: 'Lake', description: 'Pack a hat' })
    expect(changesOf(event, { ...draft, location: ' ', description: '' })).toEqual({
      location: null,
      description: null,
    })
  })

  it('sends the end alone when only that changed', () => {
    const endAt = '2027-01-05T17:00:00.000Z'
    expect(changesOf(event, { ...draft, endAt })).toEqual({ endAt })
  })

  it('has both ends of a drag', () => {
    const moved = movedBy(event, { day: '2027-01-06', minute: 660 }, CHICAGO)
    expect(changesOf(event, { ...draft, ...moved })).toEqual({
      startAt: '2027-01-06T17:00:00.000Z',
      endAt: '2027-01-06T17:45:00.000Z',
    })
  })

  it('leaves out a time that is missing', () => {
    expect(changesOf(event, { ...draft, startAt: null, endAt: null })).toBeNull()
  })
})

describe('draftProblems', () => {
  const problems = (change: object, over?: EditedEvent) =>
    draftProblems({ ...draft, ...change }, over)

  it('finds none in a good draft', () => {
    expect(problems({})).toEqual([])
    expect(
      problems({
        title: 'x'.repeat(200),
        location: ` ${'x'.repeat(200)} `,
        description: 'x'.repeat(2000),
      }),
    ).toEqual([])
  })

  it.each<[DraftProblem, object]>([
    ['title_blank', { title: '  ' }],
    ['title_too_long', { title: 'x'.repeat(201) }],
    ['location_too_long', { location: 'x'.repeat(201) }],
    ['description_too_long', { description: 'x'.repeat(2001) }],
    ['time_missing', { startAt: null }],
    ['time_missing', { endAt: null }],
    ['end_not_after_start', { endAt: event.startAt }],
    ['end_not_after_start', { endAt: '2027-01-05T15:00:00.000Z' }],
  ])('finds %s', (problem, change) => {
    expect(problems(change)).toEqual([problem])
    expect(problems(change, event)).toEqual([problem])
  })

  it('finds all of them at once', () => {
    expect(problems({ title: '', endAt: event.startAt })).toEqual([
      'title_blank',
      'end_not_after_start',
    ])
  })

  it('does not hold what an event already has against a change of something else', () => {
    const odd = { ...event, title: 'x'.repeat(300), location: 'x'.repeat(300), endAt: null }
    expect(draftProblems({ ...draftOf(odd), color: 'red' }, odd)).toEqual([])
    expect(draftProblems({ ...draftOf(odd), startAt: '2027-01-05T17:00:00.000Z' }, odd)).toEqual([
      'time_missing',
    ])
  })

  it('has a plain sentence for each', () => {
    expect(problemText('title_blank')).toBe('Give the event a title.')
    expect(problemText('end_not_after_start')).toBe('The end must be after the start.')
  })
})

describe('createRequest', () => {
  it('has all of the draft, trimmed, with null for what is empty', () => {
    expect(createRequest(ID, { ...draft, location: ' Lake ', description: ' ' })).toEqual({
      id: ID,
      title: 'Water the plants',
      startAt: event.startAt,
      endAt: event.endAt,
      allDay: false,
      location: 'Lake',
      description: null,
      color: 'teal',
      fixed: false,
    })
  })

  it('is null for a draft that has problems', () => {
    expect(createRequest(ID, { ...draft, title: ' ' })).toBeNull()
    expect(createRequest(ID, { ...draft, startAt: null })).toBeNull()
    expect(createRequest(ID, { ...draft, endAt: null })).toBeNull()
  })
})

describe('editRequest and deleteQuery', () => {
  const timeSeen = { startAt: event.startAt, endAt: event.endAt, allDay: false }
  const session = { ...event, seriesId: SERIES }

  it('say what the person saw', () => {
    expect(editRequest(event, { title: 'New' }, { scope: 'event' })).toEqual({
      scope: 'event',
      timeSeen,
      title: 'New',
    })
    expect(deleteQuery(event, { scope: 'event' })).toEqual({ scope: 'event' })
  })

  it('name the series, and the yes to a fixed event', () => {
    const options = { scope: 'series', allowFixed: true } as const
    expect(editRequest(session, { fixed: false }, options)).toEqual({
      scope: 'series',
      seriesSeen: SERIES,
      timeSeen,
      fixed: false,
      allowFixed: true,
    })
    expect(deleteQuery(session, options)).toEqual({
      scope: 'series',
      seriesSeen: SERIES,
      allowFixed: 'true',
    })
  })

  it('are about the event alone when it is in no series', () => {
    expect(deleteQuery(event, { scope: 'series' })).toEqual({ scope: 'event' })
  })
})

describe('asksFirst', () => {
  const fixed = { ...event, fixed: true }
  it.each([
    ['an event that is not fixed', event, { title: 'New' }, 'event', false],
    ['a fixed event', fixed, { title: 'New' }, 'event', true],
    ['the lock alone', fixed, { fixed: false }, 'event', false],
    ['the lock with more', fixed, { fixed: false, title: 'New' }, 'event', true],
    ['the lock of the whole series', fixed, { fixed: false }, 'series', true],
    ['a delete', fixed, null, 'event', true],
  ] as const)('asks before %s', (_, changed, changes, scope, asks) => {
    expect(asksFirst(changed, changes, scope)).toBe(asks)
  })
})
