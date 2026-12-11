import { describe, expect, it } from 'vitest'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { GOOGLE_REASONS, googleErrorFields, isGoogleApiNotSetUp } from '@/lib/google-error'

// What a Google import failure log may say about Google's answer (#656): the
// HTTP status and one reason word from a closed list, nothing else of the error.

const HOSTILE_MESSAGE = 'Request failed for person@example.test with token ya29.secret-token'
const HOSTILE_URL =
  'https://www.googleapis.com/calendar/v3/calendars/person%40example.test/events?access_token=ya29.secret-token'

/** A Gaxios-shaped error: the message, config and response as googleapis throws them. */
function gaxiosError(response: unknown): Error {
  return Object.assign(new Error(HOSTILE_MESSAGE), {
    name: 'GaxiosError',
    config: { url: HOSTILE_URL, headers: { Authorization: 'Bearer ya29.secret-token' } },
    response,
  })
}

/** Google's JSON error body: `errors[0].reason` (v3 style) and `status` (AIP-193). */
function googleBody(reason?: unknown, status?: unknown): unknown {
  return {
    error: {
      code: 403,
      message: `Calendar person@example.test refused, see ${HOSTILE_URL}`,
      ...(reason !== undefined && { errors: [{ reason, message: HOSTILE_MESSAGE }] }),
      ...(status !== undefined && { status }),
    },
  }
}

describe('googleErrorFields', () => {
  it('reads a disabled API: 403 with reason accessNotConfigured', () => {
    const error = gaxiosError({
      status: 403,
      data: googleBody('accessNotConfigured', 'PERMISSION_DENIED'),
    })
    expect(googleErrorFields(error)).toEqual({
      httpStatus: 403,
      googleReason: 'accessNotConfigured',
    })
  })

  it.each(GOOGLE_REASONS)('passes the allowed reason %s through as itself', (reason) => {
    const error = gaxiosError({ status: 400, data: googleBody(reason) })
    expect(googleErrorFields(error)).toEqual({ httpStatus: 400, googleReason: reason })
  })

  it('falls back to error.status when errors[0] has no reason', () => {
    const error = gaxiosError({ status: 403, data: googleBody(undefined, 'SERVICE_DISABLED') })
    expect(googleErrorFields(error)).toEqual({ httpStatus: 403, googleReason: 'SERVICE_DISABLED' })
  })

  it('falls back to error.status when errors is empty', () => {
    const data = { error: { errors: [], status: 'UNAUTHENTICATED' } }
    expect(googleErrorFields(gaxiosError({ status: 401, data }))).toEqual({
      httpStatus: 401,
      googleReason: 'UNAUTHENTICATED',
    })
  })

  it.each([
    ['an unknown reason', googleBody('keyInvalid')],
    ['an unknown status with no reason', googleBody(undefined, 'INTERNAL')],
    ['a reason that is not a string', googleBody(42, { nested: true })],
    ['a free-text reason', googleBody(HOSTILE_MESSAGE)],
    ['no error body', {}],
    ['a text body', '<html>Not Found</html>'],
    ['a null body', null],
    ['an error that is not an object', { error: 'invalid_request' }],
  ])('maps %s to other', (_label, data) => {
    expect(googleErrorFields(gaxiosError({ status: 403, data }))).toEqual({
      httpStatus: 403,
      googleReason: 'other',
    })
  })

  it('never takes a reason from the prototype chain', () => {
    const data = { error: { errors: [{}], status: 'toString' } }
    expect(googleErrorFields(gaxiosError({ status: 403, data })).googleReason).toBe('other')
  })

  it('reads a status a fetch Response keeps on its prototype', () => {
    class FetchLikeResponse {
      readonly data = googleBody('rateLimitExceeded')
      get status(): number {
        return 429
      }
    }
    expect(googleErrorFields(gaxiosError(new FetchLikeResponse()))).toEqual({
      httpStatus: 429,
      googleReason: 'rateLimitExceeded',
    })
  })

  it.each([
    ['a string', '403'],
    ['a fraction', 403.5],
    ['below 100', 99],
    ['above 599', 600],
    ['missing', undefined],
  ])('leaves httpStatus out when the status is %s', (_label, status) => {
    const fields = googleErrorFields(gaxiosError({ status, data: googleBody('notFound') }))
    expect(fields).toEqual({ googleReason: 'notFound' })
    expect('httpStatus' in fields).toBe(false)
  })

  it.each([
    ['a plain Error', new Error(HOSTILE_MESSAGE)],
    ['a TypeError', new TypeError(HOSTILE_MESSAGE)],
    ['a Gaxios error with no response (a network failure)', gaxiosError(undefined)],
    ['a Gaxios error with a null response', gaxiosError(null)],
    ['a string', HOSTILE_MESSAGE],
    ['undefined', undefined],
    ['null', null],
    [
      'an object that is not an Error',
      { response: { status: 403, data: googleBody('forbidden') } },
    ],
  ])('gives neither field for %s', (_label, error) => {
    expect(googleErrorFields(error)).toEqual({})
  })

  it("unwraps drizzle's query error to the error it carries", () => {
    const cause = gaxiosError({ status: 403, data: googleBody('forbidden') })
    const wrapped = new DrizzleQueryError('select 1', [HOSTILE_MESSAGE], cause)
    expect(googleErrorFields(wrapped)).toEqual({ httpStatus: 403, googleReason: 'forbidden' })
  })

  it('gives neither field when reading the error throws', () => {
    const error = new Error(HOSTILE_MESSAGE)
    Object.defineProperty(error, 'response', {
      get(): never {
        throw new Error(HOSTILE_MESSAGE)
      },
    })
    expect(googleErrorFields(error)).toEqual({})
  })

  it('never returns the message, URL, calendar id, headers or token', () => {
    const error = gaxiosError({
      status: 403,
      statusText: HOSTILE_MESSAGE,
      headers: { 'x-goog-user': 'person@example.test' },
      config: { url: HOSTILE_URL },
      data: googleBody(HOSTILE_MESSAGE, HOSTILE_URL),
    })
    const out = JSON.stringify(googleErrorFields(error))
    expect(out).toBe('{"httpStatus":403,"googleReason":"other"}')
    for (const secret of [
      'person',
      'example.test',
      'ya29',
      'secret-token',
      'googleapis',
      'Bearer',
    ]) {
      expect(out).not.toContain(secret)
    }
  })
})

describe('isGoogleApiNotSetUp', () => {
  it.each(['accessNotConfigured', 'SERVICE_DISABLED'] as const)(
    'is true for a 403 with %s',
    (googleReason) => {
      expect(isGoogleApiNotSetUp({ httpStatus: 403, googleReason })).toBe(true)
    },
  )

  it.each([
    ['a 403 for another reason', { httpStatus: 403, googleReason: 'forbidden' }],
    ['a 403 with no reason', { httpStatus: 403 }],
    ['the reason on another status', { httpStatus: 400, googleReason: 'accessNotConfigured' }],
    ['the reason with no status', { googleReason: 'SERVICE_DISABLED' }],
    ['no fields', {}],
  ] as const)('is false for %s', (_label, fields) => {
    expect(isGoogleApiNotSetUp(fields)).toBe(false)
  })
})
