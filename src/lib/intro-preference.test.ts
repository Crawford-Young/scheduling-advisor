import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  INTRO_GATE_SCRIPT,
  INTRO_STORAGE_KEY,
  clearIntroPending,
  consumeIntro,
  getIntroServerSnapshot,
  getIntroSnapshot,
  isIntroPending,
  markIntroPending,
  restoreIntro,
  setIntroEnabled,
  subscribeIntro,
  subscribeIntroWithdraw,
  withdrawIntro,
} from '@/lib/intro-preference'

function stubReducedMotion(reduce: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reduce : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

/** Blocked storage (Safari private mode, a site-data policy) throws on access. */
function blockStorage(): void {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('SecurityError')
  })
}

/** Storage that reads but refuses writes (a full quota). */
function readOnlyStorage(): void {
  const readOnly = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError')
    },
  } as unknown as Storage
  vi.spyOn(window, 'localStorage', 'get').mockReturnValue(readOnly)
}

/** The serialized <head> script, exactly as the browser runs it. */
function runSerialized(): void {
  new Function(INTRO_GATE_SCRIPT)()
}

/** The same function called in-module, so coverage sees it. */
function runDirect(): void {
  markIntroPending(INTRO_STORAGE_KEY, 'data-intro', 'off', '(prefers-reduced-motion: reduce)')
}

function introAttr(): string | null {
  return document.documentElement.getAttribute('data-intro')
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-intro')
  stubReducedMotion(false)
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  document.documentElement.removeAttribute('data-intro')
})

describe.each([
  ['serialized', runSerialized],
  ['in-module', runDirect],
])('the <head> gate script (%s)', (_label, runGateScript) => {
  it('marks the intro pending on a first visit (nothing stored)', () => {
    runGateScript()
    expect(introAttr()).toBe('pending')
  })

  it('leaves a repeat visit unmarked once the intro has played', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    runGateScript()
    expect(introAttr()).toBeNull()
  })

  it('marks the intro pending again when Settings turned it back on', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    runGateScript()
    expect(introAttr()).toBe('pending')
  })

  it('never marks the intro under prefers-reduced-motion', () => {
    stubReducedMotion(true)
    runGateScript()
    expect(introAttr()).toBeNull()
  })

  it('marks nothing, and does not throw, when storage throws', () => {
    blockStorage()
    expect(runGateScript).not.toThrow()
    expect(introAttr()).toBeNull()
  })

  it('never consumes the flag itself (a public page must not use up the intro)', () => {
    runGateScript()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })
})

describe('isIntroPending / clearIntroPending', () => {
  it('reads the pending mark the script left on <html>', () => {
    expect(isIntroPending()).toBe(false)
    document.documentElement.setAttribute('data-intro', 'pending')
    expect(isIntroPending()).toBe(true)
  })

  it('does not treat a non-pending value as pending (value-scoped, not presence)', () => {
    document.documentElement.setAttribute('data-intro', '')
    expect(isIntroPending()).toBe(false)
  })

  it('is never pending under prefers-reduced-motion, whatever the mark says', () => {
    document.documentElement.setAttribute('data-intro', 'pending')
    stubReducedMotion(true)
    expect(isIntroPending()).toBe(false)
  })

  it('is no longer pending once the cover failsafe has shown the page (slow hydration)', () => {
    document.documentElement.setAttribute('data-intro', 'pending')
    const cover = document.createElement('div')
    cover.setAttribute('data-intro-cover', '')
    document.body.append(cover)
    expect(isIntroPending()).toBe(true)
    // What the 4 s CSS failsafe animation leaves behind.
    cover.style.visibility = 'hidden'
    expect(isIntroPending()).toBe(false)
    cover.remove()
  })

  it('clears the mark so the intro plays at most once per page load', () => {
    document.documentElement.setAttribute('data-intro', 'pending')
    clearIntroPending()
    expect(introAttr()).toBeNull()
    expect(isIntroPending()).toBe(false)
  })
})

describe('consumeIntro', () => {
  it('turns the stored flag off, so the next load stays quiet', () => {
    consumeIntro()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
  })

  it('swallows a throwing storage write', () => {
    readOnlyStorage()
    expect(consumeIntro).not.toThrow()
  })

  it('returns what was stored before, so a withdrawn intro can be put back', () => {
    expect(consumeIntro()).toBeNull()
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    expect(consumeIntro()).toBe('on')
  })

  it('returns null, without throwing, when storage is blocked', () => {
    blockStorage()
    expect(consumeIntro()).toBeNull()
  })
})

describe('restoreIntro', () => {
  it('puts back a first visit (nothing stored)', () => {
    restoreIntro(consumeIntro())
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })

  it('puts back a Settings "on"', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    restoreIntro(consumeIntro())
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
  })

  it('swallows a throwing storage write', () => {
    readOnlyStorage()
    expect(() => restoreIntro('on')).not.toThrow()
  })
})

describe('withdrawIntro + subscribeIntroWithdraw', () => {
  it('tells subscribers this load rendered a 404, until they unsubscribe', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeIntroWithdraw(listener)
    withdrawIntro()
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    withdrawIntro()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('is harmless with nobody listening (a 404 outside the app layout)', () => {
    expect(withdrawIntro).not.toThrow()
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBeNull()
  })
})

describe('Settings snapshot', () => {
  it('reads "on" before the intro has ever played', () => {
    expect(getIntroSnapshot()).toBe('on')
  })

  it('reads "off" after the intro played', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'off')
    expect(getIntroSnapshot()).toBe('off')
  })

  it('reads "on" when Settings turned it back on', () => {
    localStorage.setItem(INTRO_STORAGE_KEY, 'on')
    expect(getIntroSnapshot()).toBe('on')
  })

  it('reads "unavailable" when storage throws', () => {
    blockStorage()
    expect(getIntroSnapshot()).toBe('unavailable')
  })

  it('renders "off" on the server, the common case after the first visit', () => {
    expect(getIntroServerSnapshot()).toBe('off')
  })
})

describe('setIntroEnabled + subscribeIntro', () => {
  it('stores the choice and tells same-tab subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeIntro(listener)
    expect(setIntroEnabled(true)).toBe(true)
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(setIntroEnabled(false)).toBe(true)
    expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    setIntroEnabled(true)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('follows changes made in another tab', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeIntro(listener)
    window.dispatchEvent(new StorageEvent('storage', { key: INTRO_STORAGE_KEY }))
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('reports failure, without throwing or notifying, when storage throws', () => {
    readOnlyStorage()
    const listener = vi.fn()
    const unsubscribe = subscribeIntro(listener)
    expect(setIntroEnabled(true)).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })
})
