import { describe, expect, it } from 'vitest'
import { signInAddress } from './sign-in-address'

const DOMAIN = '@example.test'
const LONGEST = 254

describe('signInAddress', () => {
  it('trims and lower-cases what was typed', () => {
    expect(signInAddress.parse('  Ada@Example.Test ')).toBe('ada@example.test')
  })

  it.each([
    ['nothing', ''],
    ['no address', 'ada'],
    ['two addresses', 'ada@example.test,eve@example.test'],
    ['more than an inbox can have', `${'a'.repeat(LONGEST)}${DOMAIN}`],
    ['something else', { email: 'ada@example.test' }],
  ])('refuses %s', (_label, typed) => {
    expect(signInAddress.safeParse(typed).success).toBe(false)
  })
})
