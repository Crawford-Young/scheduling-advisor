import { describe, expect, it } from 'vitest'
import { importErrorFields } from '@/lib/import-error'
import { OutlookError } from '@/lib/outlook-error'

describe('importErrorFields (cybond-specs#62)', () => {
  it('reads a Google refusal', () => {
    const refusal = Object.assign(new Error('secret'), {
      response: { status: 403, data: { error: { errors: [{ reason: 'forbidden' }] } } },
    })

    expect(importErrorFields(refusal)).toEqual({ httpStatus: 403, googleReason: 'forbidden' })
  })

  it('reads a Microsoft refusal', () => {
    expect(importErrorFields(new OutlookError('graph', 'ErrorAccessDenied', 403))).toEqual({
      httpStatus: 403,
      outlookStage: 'graph',
      outlookReason: 'ErrorAccessDenied',
    })
  })

  it('says nothing of any other error', () => {
    expect(importErrorFields(new Error('secret'))).toEqual({})
    expect(importErrorFields('secret')).toEqual({})
  })
})
