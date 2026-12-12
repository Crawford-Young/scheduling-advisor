import { describe, it, expect } from 'vitest'
import { titlePrefix } from '../e2e/support/title-prefix'

/**
 * `deleteEventsTitled` and `eventsTitled` match a title by prefix, and specs
 * run in parallel on one database, so one spec's prefix must never be a prefix
 * of another's, or its cleanup deletes the sibling's rows.
 */
describe('titlePrefix', () => {
  it('is not a prefix of the output for a slug that extends it', () => {
    const short = titlePrefix('E2E select', 'long press')
    const long = titlePrefix('E2E select', 'long press release')
    expect(long.startsWith(short)).toBe(false)
    expect(short.startsWith(long)).toBe(false)
  })

  it('keeps a title built on it matching its own prefix only', () => {
    const own = titlePrefix('E2E scope', 'one')
    const sibling = titlePrefix('E2E scope', 'one-off')
    expect(`${own} two`.startsWith(own)).toBe(true)
    expect(`${sibling} two`.startsWith(own)).toBe(false)
  })

  it('rejects a slug holding the terminator or a LIKE wildcard', () => {
    expect(() => titlePrefix('E2E', 'a:b')).toThrow()
    expect(() => titlePrefix('E2E', '100%')).toThrow()
    expect(() => titlePrefix('E2E', 'a_b')).toThrow()
    expect(() => titlePrefix('E2E', 'a\\b')).toThrow()
  })

  it('rejects a scope holding the terminator or a LIKE wildcard', () => {
    expect(() => titlePrefix('E2E:', 'a')).toThrow()
    expect(() => titlePrefix('E2E_x', 'a')).toThrow()
  })
})
