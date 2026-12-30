import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { describe, expect, it } from 'vitest'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { mayBeStored } from './may-be-stored'

describe('mayBeStored', () => {
  it.each([
    ['signed out', new Error(SIGNED_OUT_ACTION_MESSAGE)],
    ['a page from an older build', new UnrecognizedActionError('Server Action not found')],
  ])('is false when turned away: %s', (_, error) => {
    expect(mayBeStored(error)).toBe(false)
  })

  it('is true when no answer came', () => {
    expect(mayBeStored(new TypeError('Failed to fetch'))).toBe(true)
  })
})
