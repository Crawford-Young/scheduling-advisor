import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isPhoneWidth,
  isPhoneWidthOnServer,
  PHONE_QUERY,
  subscribeToPhoneWidth,
} from './phone-width'

// Tailwind 4's `max-md:` is `@media (width < 48rem)`: the script must ask the
// very same question, or at a fractional width (767.5px) or a larger default
// font the CSS and the script disagree on which shell is showing.
const TAILWIND_BELOW_MD = '(width < 48rem)'

const originalMatchMedia = window.matchMedia

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

function stubMatchMedia(matches: boolean) {
  const mql = { matches, addEventListener: vi.fn(), removeEventListener: vi.fn() }
  const matchMedia = vi.fn().mockReturnValue(mql)
  window.matchMedia = matchMedia as unknown as typeof window.matchMedia
  return { matchMedia, mql }
}

describe('phone width', () => {
  it("asks the same media query as Tailwind's max-md variant", () => {
    expect(PHONE_QUERY).toBe(TAILWIND_BELOW_MD)
  })

  it('reads the query on the client and answers false on the server', () => {
    const { matchMedia } = stubMatchMedia(true)
    expect(isPhoneWidth()).toBe(true)
    expect(matchMedia).toHaveBeenCalledWith(TAILWIND_BELOW_MD)
    expect(isPhoneWidthOnServer()).toBe(false)
  })

  it('subscribes to changes of the query and unsubscribes', () => {
    const { mql } = stubMatchMedia(false)
    const onChange = vi.fn()
    const unsubscribe = subscribeToPhoneWidth(onChange)
    expect(mql.addEventListener).toHaveBeenCalledWith('change', onChange)
    unsubscribe()
    expect(mql.removeEventListener).toHaveBeenCalledWith('change', onChange)
  })
})
