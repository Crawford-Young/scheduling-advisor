import { describe, expect, it } from 'vitest'
import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  API_ROUTES,
  apiErrorSchema,
  checkInSchema,
  createEventRequestSchema,
  deleteEventQuerySchema,
  editEventRequestSchema,
  eventSchema,
  habitsQuerySchema,
  planItemSchema,
  profileSchema,
  saveCheckInRequestSchema,
  scheduleQuerySchema,
  scheduleSchema,
} from '@/lib/api-v1/contract'

const TAP = '2027-01-04T15:30:00.000Z'
const DAY = { kind: 'day', answer: 'did', checkedInAt: TAP }
const RESULT = { itemId: 'squat', status: 'done' }
const SESSION = {
  kind: 'session',
  routeId: 'main',
  results: [RESULT],
  checkedInAt: TAP,
}
const HTTP_ERROR_MIN = 400

describe('the schedule query', () => {
  const ask = (query: object): boolean => scheduleQuerySchema.safeParse(query).success

  it('takes one day up to a week', () => {
    expect(ask({ from: '2027-01-04', to: '2027-01-04' })).toBe(true)
    expect(ask({ from: '2027-01-04', to: '2027-01-10' })).toBe(true)
  })

  it('refuses more than a week, a backward range and a missing end', () => {
    expect(ask({ from: '2027-01-04', to: '2027-01-11' })).toBe(false)
    expect(ask({ from: '2027-01-04', to: '2027-01-03' })).toBe(false)
    expect(ask({ from: '2027-01-04' })).toBe(false)
  })

  it('refuses an impossible date, an unknown zone and an unknown key', () => {
    expect(ask({ from: '2027-02-30', to: '2027-02-30' })).toBe(false)
    expect(ask({ from: '1999-12-31', to: '1999-12-31' })).toBe(false)
    expect(ask({ from: '2027-01-04', to: '2027-01-04', timeZone: 'Mars/Base' })).toBe(false)
    expect(ask({ from: '2027-01-04', to: '2027-01-04', userId: 'u1' })).toBe(false)
  })

  it('answers the zone in the spelling Intl resolves', () => {
    expect(habitsQuerySchema.parse({ timeZone: 'america/chicago' })).toEqual({
      timeZone: 'America/Chicago',
    })
    expect(habitsQuerySchema.parse({})).toEqual({})
  })
})

const NUL = 'a\u0000b'
const HALF_PAIR = 'a\ud83d'
/** A circuit's one part, lifted with `weight`: the deepest text a result holds. */
const lifted = (weight: string): object => ({
  ...RESULT,
  actual: {
    kind: 'circuit',
    rounds: 1,
    parts: [{ partId: 'press', actual: { kind: 'sets', reps: [5], weight } }],
  },
})

describe('the check-in request', () => {
  const ask = (body: object): boolean => saveCheckInRequestSchema.safeParse(body).success

  it('takes both kinds', () => {
    expect(ask(DAY)).toBe(true)
    expect(ask({ ...DAY, note: null })).toBe(true)
    expect(ask(SESSION)).toBe(true)
    expect(ask({ ...DAY, note: 'Easy 😀' })).toBe(true)
    expect(ask({ ...SESSION, results: [lifted('10 kg')] })).toBe(true)
    expect(ask({ ...SESSION, results: [{ ...RESULT, note: 'Easy 😀' }] })).toBe(true)
  })

  it.each([
    ['no moment', { ...DAY, checkedInAt: undefined }],
    ['a moment without milliseconds', { ...DAY, checkedInAt: '2027-01-04T15:30:00Z' }],
    ['a moment with an offset', { ...DAY, checkedInAt: '2027-01-04T15:30:00.000+01:00' }],
    ['a year no column can hold', { ...DAY, checkedInAt: '0000-01-04T15:30:00.000Z' }],
    ['a moment before the first year', { ...DAY, checkedInAt: '1899-12-31T23:59:59.999Z' }],
    ['an unknown answer', { ...DAY, answer: 'maybe' }],
    ['a user id', { ...DAY, userId: 'someone' }],
    ['a reminder lead time', { ...DAY, remindMinutesBefore: 15 }],
    ['the reminders switch', { ...SESSION, remindersEnabled: true }],
    ['a note past the cap', { ...DAY, note: 'x'.repeat(501) }],
    ['a note with U+0000', { ...DAY, note: NUL }],
    ['a note with half a surrogate pair', { ...DAY, note: HALF_PAIR }],
    ['a result note with U+0000', { ...SESSION, results: [{ ...RESULT, note: NUL }] }],
    ['a result note with half a pair', { ...SESSION, results: [{ ...RESULT, note: HALF_PAIR }] }],
    ['a typed weight with U+0000', { ...SESSION, results: [lifted(NUL)] }],
    ['an item id with U+0000', { ...SESSION, results: [{ ...RESULT, itemId: NUL }] }],
    ['a route id with half a pair', { ...SESSION, routeId: HALF_PAIR }],
    ['no results', { ...SESSION, results: [] }],
    ['an item twice', { ...SESSION, results: [...SESSION.results, ...SESSION.results] }],
    ['no route', { ...SESSION, routeId: undefined }],
    ['an unknown kind', { ...DAY, kind: 'week' }],
  ])('refuses %s', (_, body) => {
    expect(ask(body)).toBe(false)
  })
})

const EVENT_ID = '3f1d2c4b-5a69-4788-9c0d-1e2f3a4b5c6d'
const NEW_EVENT = {
  id: EVENT_ID,
  title: 'Read a chapter',
  startAt: '2027-01-04T15:00:00.000Z',
  endAt: '2027-01-04T16:00:00.000Z',
}

describe('the create request', () => {
  const ask = (body: object): boolean => createEventRequestSchema.safeParse(body).success

  it('takes the four fields an event needs, and the rest of the form', () => {
    expect(ask(NEW_EVENT)).toBe(true)
    expect(ask({ ...NEW_EVENT, allDay: false, location: null, color: 'teal', fixed: true })).toBe(
      true,
    )
  })

  it('trims a place and a description, and stores an empty one as none', () => {
    const { location, description } = createEventRequestSchema.parse({
      ...NEW_EVENT,
      location: '  Park ',
      description: '   ',
    })
    expect(location).toBe('Park')
    expect(description).toBeNull()
  })

  it.each([
    ['no id', { id: undefined }],
    ['an id that is no uuid', { id: 'local-1' }],
    ['a blank title', { title: '  ' }],
    ['a title past the cap', { title: 'x'.repeat(201) }],
    ['a title with U+0000', { title: NUL }],
    ['a place with half a surrogate pair', { location: HALF_PAIR }],
    ['a description past the cap', { description: 'x'.repeat(2001) }],
    ['no end', { endAt: undefined }],
    ['an end at the start', { endAt: NEW_EVENT.startAt }],
    ['a start with an offset', { startAt: '2027-01-04T09:00:00.000-06:00' }],
    ['a year no column can hold', { startAt: '0000-01-04T15:00:00.000Z' }],
    ['a start in the year 50', { startAt: '0050-01-04T15:00:00.000Z' }],
    ['a start before the first year', { startAt: '1899-12-31T23:59:59.999Z' }],
    ['a colour of its own', { color: '#ff0000' }],
    ['the name of the default colour', { color: 'default' }],
    ['a user id', { userId: 'someone' }],
    ['a visibility', { visibility: 'public' }],
    ['a colour as a code', { colorHex: '#0b8043' }],
    ['a reminder lead time', { remindMinutesBefore: 15 }],
    ['the reminders switch', { remindersEnabled: true }],
  ])('refuses %s', (_, change) => {
    expect(ask({ ...NEW_EVENT, ...change })).toBe(false)
  })
})

const IN_SERIES = { scope: 'series', seriesSeen: EVENT_ID }

describe('the edit request', () => {
  const SEEN = { startAt: NEW_EVENT.startAt, endAt: NEW_EVENT.endAt, allDay: false }
  const MOVED = { startAt: '2027-01-05T15:00:00.000Z', endAt: '2027-01-05T16:00:00.000Z' }
  const UNTIMED = { startAt: null, endAt: null, allDay: false }
  const ask = (change: object): boolean =>
    editEventRequestSchema.safeParse({ scope: 'event', timeSeen: SEEN, ...change }).success

  it.each([
    ['a title', { title: 'Read two chapters' }],
    ['the colour taken off, in series', { color: null, ...IN_SERIES }],
    ['a new end alone', { endAt: '2027-01-04T17:00:00.000Z' }],
    ['a move', MOVED],
    ['a time for an event without one', { ...MOVED, timeSeen: UNTIMED }],
    ['a rename of an event without a time', { title: 'Read', timeSeen: UNTIMED }],
    ['a start at the first year', { startAt: '1900-01-01T00:00:00.000Z' }],
  ])('takes %s', (_, change) => {
    expect(ask(change)).toBe(true)
  })

  it.each([
    ['nothing to change', {}],
    ['nothing to change in series', IN_SERIES],
    ['a series scope that does not name the series', { title: 'Read', scope: 'series' }],
    ['a series named for one event', { title: 'Read', seriesSeen: EVENT_ID }],
    ['a confirmation alone', { allowFixed: true }],
    ['no time seen', { title: 'Read', timeSeen: undefined }],
    ['an unknown scope', { title: 'Read', scope: 'day' }],
    ['a colour as a code', { title: 'Read', colorHex: '#0b8043' }],
    ['a start past the end seen', { startAt: '2027-01-04T18:00:00.000Z' }],
    ['a time taken away', { startAt: null, endAt: null }],
    ['a start alone for an event without a time', { startAt: SEEN.startAt, timeSeen: UNTIMED }],
    ['a blank title', { title: ' ' }],
    ['a plan', { title: 'Read', details: [] }],
    ['a reminder lead time', { title: 'Read', remindMinutesBefore: 15 }],
    ['the reminders switch', { title: 'Read', remindersEnabled: true }],
    ['a start before the first year', { startAt: '1899-12-31T23:59:59.999Z' }],
    [
      'times before the first year',
      { startAt: '0050-01-04T15:00:00.000Z', endAt: '0050-01-04T16:00:00.000Z' },
    ],
    [
      'a time seen before the first year',
      { title: 'Read', timeSeen: { ...SEEN, startAt: '1899-12-31T23:59:59.999Z' } },
    ],
  ])('refuses %s', (_, change) => {
    expect(ask(change)).toBe(false)
  })
})

describe('the delete query', () => {
  const ask = (query: object): boolean => deleteEventQuerySchema.safeParse(query).success

  it('takes a scope, and the confirmation of a fixed event', () => {
    expect(ask({ scope: 'event' })).toBe(true)
    expect(ask({ ...IN_SERIES, allowFixed: 'true' })).toBe(true)
  })

  it('refuses no scope, an unknown one and an unknown key', () => {
    expect(ask({})).toBe(false)
    expect(ask({ scope: 'day' })).toBe(false)
    expect(ask({ scope: 'series' })).toBe(false)
    expect(ask({ scope: 'event', seriesSeen: EVENT_ID })).toBe(false)
    expect(ask({ scope: 'event', allowFixed: 'yes' })).toBe(false)
    expect(ask({ scope: 'event', added: 'delete' })).toBe(false)
  })
})

describe('the answers', () => {
  it('stay open to a new field', () => {
    const profile = {
      id: 'user-1',
      name: null,
      timeZone: 'UTC',
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: false,
      remindersEnabled: false,
    }
    expect(profileSchema.safeParse({ ...profile, later: 1 }).success).toBe(true)
  })

  it('always say whether a profile has reminders on, and take no other word for it', () => {
    const profile = {
      id: 'user-1',
      name: null,
      timeZone: 'UTC',
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: false,
    }
    expect(profileSchema.safeParse(profile).success).toBe(false)
    expect(profileSchema.safeParse({ ...profile, remindersEnabled: null }).success).toBe(false)
    expect(profileSchema.safeParse({ ...profile, remindersEnabled: true }).success).toBe(true)
  })

  it.each([
    ['none', null, true],
    ['the start', 0, true],
    ['ahead of it', 15, true],
    ['after it', -1, false],
    ['part of a minute', 1.5, false],
    ['left out', undefined, false],
  ])('take a reminder lead time that is %s: %s', (_, remindMinutesBefore, holds) => {
    const lead = scheduleSchema.shape.events.element.shape.remindMinutesBefore
    expect(lead.safeParse(remindMinutesBefore).success).toBe(holds)
  })

  it('always name the person a profile is of', () => {
    const profile = {
      name: null,
      timeZone: 'UTC',
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: false,
      remindersEnabled: false,
    }
    expect(profileSchema.safeParse(profile).success).toBe(false)
    expect(profileSchema.safeParse({ ...profile, id: '' }).success).toBe(false)
  })

  it.each([
    ['no time', { startAt: null, endAt: null }],
    [
      'a time before the first year of a request',
      { startAt: '0050-01-04T15:00:00.000Z', endAt: '0050-01-04T16:00:00.000Z' },
    ],
  ])('hold an event with %s, and no plan', (_, time) => {
    expect(
      eventSchema.safeParse({
        id: '3f1d2c4b-5a69-4788-9c0d-1e2f3a4b5c6d',
        title: 'Read a chapter',
        description: null,
        ...time,
        allDay: false,
        status: 'pending',
        fixed: false,
        tracked: false,
        seriesId: null,
        location: null,
        color: null,
        colorHex: null,
        remindMinutesBefore: null,
        hasPlan: false,
        checkIn: null,
        plan: null,
      }).success,
    ).toBe(true)
  })

  it('name an error with or without the event it is about', () => {
    const error = { code: 'event_changed', message: 'Changed' }
    expect(apiErrorSchema.safeParse({ error }).success).toBe(true)
    expect(apiErrorSchema.safeParse({ error, event: { id: EVENT_ID } }).success).toBe(false)
  })

  it('never carry the mark of an edited plan item', () => {
    expect(planItemSchema.shape).not.toHaveProperty('edited')
  })

  it('tell a day check-in from a session one', () => {
    expect(
      checkInSchema.parse({ kind: 'day', answer: 'didnt', note: null, checkedInAt: TAP }).kind,
    ).toBe('day')
    expect(checkInSchema.safeParse({ kind: 'session', answer: 'did' }).success).toBe(false)
  })
})

describe('the errors', () => {
  it('give every code one failing status', () => {
    expect(Object.keys(API_ERROR_STATUS).sort()).toEqual([...API_ERROR_CODES].sort())
    expect(Object.values(API_ERROR_STATUS).every((status) => status >= HTTP_ERROR_MIN)).toBe(true)
  })

  it('name clock_ahead on the check-in only', () => {
    const named = Object.entries(API_ROUTES).filter(([, { errors }]) =>
      (errors as readonly string[]).includes('clock_ahead'),
    )
    expect(named.map(([name]) => name)).toEqual(['saveCheckIn'])
    expect(API_ERROR_STATUS.clock_ahead).toBe(400)
  })

  // Every route refuses a query parameter it does not know.
  it('name invalid_request on every route', () => {
    for (const { errors } of Object.values(API_ROUTES)) expect(errors).toContain('invalid_request')
  })

  it('are unique per route', () => {
    for (const { errors } of Object.values(API_ROUTES)) {
      expect(new Set(errors).size).toBe(errors.length)
    }
  })
})
