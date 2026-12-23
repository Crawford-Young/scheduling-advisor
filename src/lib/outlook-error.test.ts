import { describe, expect, it } from 'vitest'
import { OutlookError, microsoftReasonOf, outlookErrorFields } from './outlook-error'

describe('OutlookError', () => {
  it('names the stage and nothing else in its message', () => {
    const error = new OutlookError('graph', 'ErrorAccessDenied', 403)
    expect(error.name).toBe('OutlookError')
    expect(error.message).toBe('Outlook graph call failed')
    expect(error.cause).toBeUndefined()
  })
})

describe('microsoftReasonOf', () => {
  it('reads a listed code and hides any other', () => {
    expect(microsoftReasonOf('invalid_client')).toBe('invalid_client')
    expect(microsoftReasonOf('someone@example.test')).toBe('other')
    expect(microsoftReasonOf(undefined)).toBe('other')
  })
})

describe('outlookErrorFields', () => {
  it('gives the stage, reason and status', () => {
    expect(outlookErrorFields(new OutlookError('graph', 'TooManyRequests', 429))).toEqual({
      outlookStage: 'graph',
      outlookReason: 'TooManyRequests',
      httpStatus: 429,
    })
  })

  it('omits a status there was none of', () => {
    expect(outlookErrorFields(new OutlookError('token', 'timeout'))).toEqual({
      outlookStage: 'token',
      outlookReason: 'timeout',
    })
  })

  it('says nothing about any other error', () => {
    expect(outlookErrorFields(new Error('secret'))).toEqual({})
  })
})
