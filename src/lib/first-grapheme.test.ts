import { afterEach, describe, expect, it, vi } from 'vitest'
import { firstGrapheme } from './first-grapheme'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('firstGrapheme', () => {
  it.each([
    ['a letter', 'Sunny', 'S'],
    ['an emoji outside the basic plane', '🌻 Sunny', '🌻'],
    ['a flag', '🇳🇿 Kiwi', '🇳🇿'],
    ['a skin tone', '👍🏽 Sam', '👍🏽'],
    ['a joined emoji', '👩‍👩‍👧 Trio', '👩‍👩‍👧'],
    ['a combining accent', 'e\u0301mile', 'e\u0301'],
  ])('keeps %s whole', (_what, text, first) => {
    expect(firstGrapheme(text)).toBe(first)
  })

  it('is empty for empty text', () => {
    expect(firstGrapheme('')).toBe('')
  })

  it('skips spaces before the name', () => {
    expect(firstGrapheme('  Sunny')).toBe('S')
    expect(firstGrapheme('   ')).toBe('')
  })

  it('takes a whole code point where the browser has no segmenter', async () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined })
    vi.resetModules()
    const { firstGrapheme: fallback } = await import('./first-grapheme')
    expect(fallback('🌻 Sunny')).toBe('🌻')
    expect(fallback('')).toBe('')
  })
})
