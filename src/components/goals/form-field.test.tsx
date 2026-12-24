import { describe, expect, it } from 'vitest'
import { SELECT_CLASS } from './form-field'

describe('SELECT_CLASS', () => {
  it('makes a native select a 44px target', () => {
    const tokens = SELECT_CLASS.split(' ')
    expect(tokens).toContain('h-11')
    expect(tokens).not.toContain('h-10')
  })
})
