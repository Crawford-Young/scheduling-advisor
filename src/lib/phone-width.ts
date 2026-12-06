/** Below Tailwind's `md` breakpoint (768 px): the phone shell (tab bar, no sidebar or fab). */
export const PHONE_QUERY = '(max-width: 767px)'

/** useSyncExternalStore subscribe for the phone-width media query. */
export function subscribeToPhoneWidth(onChange: () => void): () => void {
  const mql = window.matchMedia(PHONE_QUERY)
  mql.addEventListener('change', onChange)
  return () => mql.removeEventListener('change', onChange)
}

export function isPhoneWidth(): boolean {
  return window.matchMedia(PHONE_QUERY).matches
}

/**
 * The server cannot know the width: it (and the hydration pass) renders the desktop
 * shape, then the client snapshot takes over without a mismatch.
 */
export function isPhoneWidthOnServer(): boolean {
  return false
}
