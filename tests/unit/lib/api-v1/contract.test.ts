import { describe, expect, it } from 'vitest'
import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  API_ROUTES,
  checkInSchema,
  eventSchema,
  habitsQuerySchema,
  planItemSchema,
  profileSchema,
  saveCheckInRequestSchema,
  scheduleQuerySchema,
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
    ['an unknown answer', { ...DAY, answer: 'maybe' }],
    ['a user id', { ...DAY, userId: 'someone' }],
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

describe('the answers', () => {
  it('stay open to a new field', () => {
    const profile = {
      name: null,
      timeZone: 'UTC',
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: false,
    }
    expect(profileSchema.safeParse({ ...profile, later: 1 }).success).toBe(true)
  })

  it('hold an event with no time and no plan', () => {
    expect(
      eventSchema.safeParse({
        id: '3f1d2c4b-5a69-4788-9c0d-1e2f3a4b5c6d',
        title: 'Read a chapter',
        description: null,
        startAt: null,
        endAt: null,
        allDay: false,
        status: 'pending',
        fixed: false,
        tracked: false,
        seriesId: null,
        location: null,
        color: null,
        colorHex: null,
        hasPlan: false,
        checkIn: null,
        plan: null,
      }).success,
    ).toBe(true)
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
