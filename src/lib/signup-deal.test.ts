import { describe, expect, it } from 'vitest'
import { formatSignupDeal } from '@/lib/signup-deal'

describe('formatSignupDeal', () => {
  it('names the deal and its tokens, with no date', () => {
    expect(formatSignupDeal({ label: 'Launch week', tokens: 50 })).toBe(
      'Launch week: 50 free tokens for new accounts',
    )
  })
})
