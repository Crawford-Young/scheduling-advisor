import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'
import { CHAT_STREAM_ERROR_MESSAGE, CHAT_TOO_LARGE_MESSAGE, isConnectionLost } from './stream-error'

function httpError(statusCode: number): APICallError {
  return new APICallError({
    message: 'failed',
    url: '/api/chat',
    requestBodyValues: undefined,
    statusCode,
  })
}

// cybond-specs#48 review: an error that is neither an HTTP answer nor the
// error the route streams is the connection failing, and the turn may still
// be running on the server.
describe('isConnectionLost', () => {
  it.each([
    ['a fetch that failed', new TypeError('Failed to fetch')],
    ['a stream that broke', new TypeError('network error')],
    ['any other error', new Error('boom')],
  ])('true for %s', (_, error) => {
    expect(isConnectionLost(error)).toBe(true)
  })

  it.each([
    ['the error the route streams', new Error(CHAT_STREAM_ERROR_MESSAGE)],
    ['the one for a reply the output cap cut', new Error(CHAT_TOO_LARGE_MESSAGE)],
    ['an HTTP answer', httpError(502)],
    ['a 409', httpError(409)],
  ])('false for %s', (_, error) => {
    expect(isConnectionLost(error)).toBe(false)
  })
})

it('says what to do about a reply that was too large', () => {
  expect(CHAT_TOO_LARGE_MESSAGE).toBe(
    'That was too much for one answer. Ask for one part at a time.',
  )
})
