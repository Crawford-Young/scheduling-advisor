/**
 * The intro splash's play-once gate (#128). The choice lives in this browser's
 * localStorage, so it needs no schema and works signed out:
 *
 * - nothing stored: a first visit, so the intro plays on the next app page load;
 * - `'off'`: it played (or Settings turned it off), so it stays quiet;
 * - `'on'`: Settings turned it back on, so it plays on the next load.
 *
 * The decision is made BEFORE first paint by `INTRO_GATE_SCRIPT` in the root
 * layout's <head>: it marks `<html data-intro="pending">`, and the app layout's
 * splash cover is visible only under that mark, so app content never flashes
 * before the splash and a repeat visit never shows a cover. The script never
 * writes the flag: a public page or the 404 must not use up the intro, which
 * plays only once the visitor reaches an app page (`consumeIntro`). A 404 that
 * renders inside the app layout stands the splash down (`withdrawIntro`).
 *
 * Every storage access is wrapped: with storage blocked the intro never plays
 * and every page renders as usual.
 */

export const INTRO_STORAGE_KEY = 'cybond-intro'
export const INTRO_ATTR = 'data-intro'
/** Marks the app layout's pre-hydration cover (SplashAnimationClient). */
const INTRO_COVER_ATTR = 'data-intro-cover'
const INTRO_PENDING = 'pending'
const INTRO_OFF = 'off'
const INTRO_ON = 'on'
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const INTRO_CHANGE_EVENT = 'cybond-intro-change'
const INTRO_WITHDRAW_EVENT = 'cybond-intro-withdraw'

export type IntroSnapshot = 'on' | 'off' | 'unavailable'

/**
 * Serialized into the <head> script, so it must stay self-contained: every
 * value arrives as an argument, nothing is read from the module scope.
 * Exported for its tests only (v8 cannot see a run of the serialized copy).
 */
export function markIntroPending(key: string, attr: string, off: string, query: string): void {
  try {
    if (window.localStorage.getItem(key) === off) return
    if (window.matchMedia(query).matches) return
    document.documentElement.setAttribute(attr, 'pending')
  } catch {
    // Storage blocked: without a way to remember, the intro never plays.
  }
}

export const INTRO_GATE_SCRIPT = `(${markIntroPending.toString()})(${[
  INTRO_STORAGE_KEY,
  INTRO_ATTR,
  INTRO_OFF,
  REDUCED_MOTION_QUERY,
]
  .map((value) => JSON.stringify(value))
  .join(',')})`

function prefersReducedMotion(): boolean {
  return window.matchMedia(REDUCED_MOTION_QUERY).matches
}

/**
 * True once the cover's CSS failsafe (globals.css) has hidden it: hydration
 * came so late that the visitor is already looking at the page, and an intro
 * now would play over content they are reading.
 */
function introFailsafeFired(): boolean {
  const cover = document.querySelector(`[${INTRO_COVER_ATTR}]`)
  return cover !== null && window.getComputedStyle(cover).visibility === 'hidden'
}

/** True when this page load should play the intro. */
export function isIntroPending(): boolean {
  return (
    document.documentElement.getAttribute(INTRO_ATTR) === INTRO_PENDING &&
    !prefersReducedMotion() &&
    !introFailsafeFired()
  )
}

/** Drops the pending mark, so the intro plays at most once per page load. */
export function clearIntroPending(): void {
  document.documentElement.removeAttribute(INTRO_ATTR)
}

/**
 * Marks the intro as played: the next load stays quiet. Returns what was
 * stored before, for `restoreIntro` (null when nothing was, or storage threw).
 */
export function consumeIntro(): string | null {
  try {
    const prior = window.localStorage.getItem(INTRO_STORAGE_KEY)
    window.localStorage.setItem(INTRO_STORAGE_KEY, INTRO_OFF)
    return prior
  } catch {
    // A failed write only means the intro may play again next load.
    return null
  }
}

/** Undoes `consumeIntro`: puts back the value it returned. */
export function restoreIntro(prior: string | null): void {
  try {
    if (prior === null) window.localStorage.removeItem(INTRO_STORAGE_KEY)
    else window.localStorage.setItem(INTRO_STORAGE_KEY, prior)
  } catch {
    // A failed write leaves the intro used up, as it would have been anyway.
  }
}

/**
 * Called by the 404. An app route that calls notFound() after the (app)
 * layout has streamed renders its 404 inside the app shell, splash included;
 * this tells that splash to stand down without using up the intro. With no
 * splash listening (a 404 outside the app layout), it does nothing.
 */
export function withdrawIntro(): void {
  window.dispatchEvent(new Event(INTRO_WITHDRAW_EVENT))
}

export function subscribeIntroWithdraw(onWithdraw: () => void): () => void {
  window.addEventListener(INTRO_WITHDRAW_EVENT, onWithdraw)
  return () => window.removeEventListener(INTRO_WITHDRAW_EVENT, onWithdraw)
}

export function getIntroSnapshot(): IntroSnapshot {
  try {
    return window.localStorage.getItem(INTRO_STORAGE_KEY) === INTRO_OFF ? 'off' : 'on'
  } catch {
    return 'unavailable'
  }
}

export function getIntroServerSnapshot(): IntroSnapshot {
  return 'off'
}

export function subscribeIntro(onChange: () => void): () => void {
  window.addEventListener('storage', onChange)
  window.addEventListener(INTRO_CHANGE_EVENT, onChange)
  return () => {
    window.removeEventListener('storage', onChange)
    window.removeEventListener(INTRO_CHANGE_EVENT, onChange)
  }
}

/** Stores the Settings choice; false when the browser refused the write. */
export function setIntroEnabled(enabled: boolean): boolean {
  try {
    window.localStorage.setItem(INTRO_STORAGE_KEY, enabled ? INTRO_ON : INTRO_OFF)
  } catch {
    return false
  }
  window.dispatchEvent(new Event(INTRO_CHANGE_EVENT))
  return true
}
