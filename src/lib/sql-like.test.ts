import { describe, expect, it } from 'vitest'
import { escapeLikePattern } from '@/lib/sql-like'

const BACKSLASH = String.fromCodePoint(0x5c)

describe('escapeLikePattern', () => {
  it('leaves text with no wildcard alone', () => {
    expect(escapeLikePattern('dentist at 9')).toBe('dentist at 9')
  })

  it('escapes every percent sign', () => {
    expect(escapeLikePattern('50%off%')).toBe(`50${BACKSLASH}%off${BACKSLASH}%`)
  })

  it('escapes every underscore', () => {
    expect(escapeLikePattern('a_b_')).toBe(`a${BACKSLASH}_b${BACKSLASH}_`)
  })

  it('escapes a backslash first, so the escapes it adds are not escaped again', () => {
    expect(escapeLikePattern(`${BACKSLASH}%`)).toBe(`${BACKSLASH}${BACKSLASH}${BACKSLASH}%`)
  })
})
