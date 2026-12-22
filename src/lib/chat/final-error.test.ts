import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'
import { isFinalError } from './final-error'

const callError = (statusCode?: number): APICallError =>
  new APICallError({
    message: 'failed',
    url: '/api/chat',
    requestBodyValues: {},
    statusCode,
  })

describe('isFinalError', () => {
  it.each([400, 401, 402, 403])('is final for a %s, which the next send would meet again', (s) => {
    expect(isFinalError(callError(s))).toBe(true)
  })

  it.each([409, 429, 500])('is not final for a %s, which a later send can get past', (s) => {
    expect(isFinalError(callError(s))).toBe(false)
  })

  it('is not final for a call error with no status, such as a dropped connection', () => {
    expect(isFinalError(callError())).toBe(false)
  })

  it('is not final for an error the route streamed', () => {
    expect(isFinalError(new Error('stream failed'))).toBe(false)
  })
})
