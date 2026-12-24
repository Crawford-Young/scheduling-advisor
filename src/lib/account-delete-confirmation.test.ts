import { describe, expect, it } from 'vitest'
import {
  CONFIRMATION_MAX_LENGTH,
  confirmationWord,
  isDeletionConfirmed,
} from '@/lib/account-delete-confirmation'

describe('confirmationWord', () => {
  it('is the username, or "delete" for a person without one', () => {
    expect(confirmationWord('ada_1')).toBe('ada_1')
    expect(confirmationWord(null)).toBe('delete')
  })
})

describe('isDeletionConfirmed', () => {
  it.each(['ada_1', '  ada_1 ', 'Ada_1', 'ADA_1\n'])('takes %j for ada_1', (typed) => {
    expect(isDeletionConfirmed('ada_1', typed)).toBe(true)
  })

  it.each(['', ' ', 'ada_', 'ada_12', '@ada_1', 'delete', 'ada 1'])(
    'refuses %j for ada_1',
    (typed) => {
      expect(isDeletionConfirmed('ada_1', typed)).toBe(false)
    },
  )

  it('takes the word only from a person without a username', () => {
    expect(isDeletionConfirmed(null, ' Delete ')).toBe(true)
    expect(isDeletionConfirmed(null, '')).toBe(false)
    expect(isDeletionConfirmed(null, 'null')).toBe(false)
  })

  it('leaves room for every username', () => {
    expect(CONFIRMATION_MAX_LENGTH).toBeGreaterThan(20)
  })
})
