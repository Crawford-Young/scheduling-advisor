/**
 * Below Tailwind's `md` breakpoint: the phone shell (tab bar, no sidebar or fab).
 * Word for word the query Tailwind 4 writes for `max-md:`, so the script and the
 * CSS agree at fractional widths (767.5 px) and under a larger default font.
 */
export const PHONE_QUERY = '(width < 48rem)'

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
