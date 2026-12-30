import { describe, expect, it } from 'vitest'
import { EVENT_COLORS } from '@/lib/ui'
import { DEFAULT_COLOR, colorName, knownColor, storedColor } from './template-color'

describe('template colour (#828)', () => {
  it('the default colour is the no-colour choice', () => {
    expect(DEFAULT_COLOR).toBe('default')
    expect(EVENT_COLORS).toContain(DEFAULT_COLOR)
  })

  it('keeps every known event colour', () => {
    for (const color of EVENT_COLORS) expect(knownColor(color)).toBe(color)
  })

  it('reads no colour, or one the rules no longer know, as the default', () => {
    expect(knownColor(null)).toBe('default')
    expect(knownColor('not-a-colour')).toBe('default')
  })

  it('names a colour in words', () => {
    expect(colorName('blue')).toBe('Blue')
  })
})

describe('storedColor', () => {
  it('stores the default as no colour and any other by its name', () => {
    expect(storedColor(DEFAULT_COLOR)).toBeNull()
    expect(storedColor('blue')).toBe('blue')
  })
})
