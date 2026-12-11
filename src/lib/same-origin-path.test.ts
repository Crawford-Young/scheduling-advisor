import { describe, expect, it } from 'vitest'
import { isSameOriginPath, sameOriginPathOr } from './same-origin-path'

describe('isSameOriginPath', () => {
  it.each([
    '/',
    '/calendar',
    '/settings',
    '/settings#google-import',
    '/calendar?view=week&date=2026-12-10',
    '/%5Cevil',
    '/a/b/c',
  ])('accepts %s', (raw) => {
    expect(isSameOriginPath(raw)).toBe(true)
  })

  it.each([
    '/\\evil',
    '/\\\\evil',
    '//evil',
    '///evil',
    'https://evil.example',
    'evil',
    '',
    '\\evil',
    '/\tevil',
    '/\t/evil',
    '\t//evil',
    '/\n/evil',
    '/\r/evil',
    ' //evil',
    '/ /evil',
    '/a\\b',
    '/\u0000x',
    '/\u007fx',
  ])('refuses %j', (raw) => {
    expect(isSameOriginPath(raw)).toBe(false)
  })
})

describe('sameOriginPathOr', () => {
  it('returns a valid path unchanged', () => {
    expect(sameOriginPathOr('/calendar', '/')).toBe('/calendar')
  })

  it('returns the fallback for an unsafe value', () => {
    expect(sameOriginPathOr('/\\evil', '/')).toBe('/')
  })
})
