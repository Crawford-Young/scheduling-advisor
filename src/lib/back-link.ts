/**
 * Where a page's back link goes (#804). A page that some links reach from
 * elsewhere is opened with `?from=<origin>`; only the origins named here are
 * followed, so the address bar can never point the link at an arbitrary path
 * or another site. With no known origin the page has no back link: these are
 * sidebar pages, with no parent to go back to.
 */
export interface BackTarget {
  readonly href: string
  readonly label: string
}

export const BACK_TO_ME: BackTarget = { href: '/me', label: 'Me' }
export const BACK_TO_CALENDAR: BackTarget = { href: '/calendar', label: 'Calendar' }
export const BACK_TO_CHECK_IN: BackTarget = { href: '/check-in', label: 'Daily check-in' }
export const BACK_TO_SETTINGS: BackTarget = { href: '/settings#security', label: 'Settings' }

const ORIGINS: ReadonlyMap<string, BackTarget> = new Map([
  ['me', BACK_TO_ME],
  ['calendar', BACK_TO_CALENDAR],
  ['check-in', BACK_TO_CHECK_IN],
])

/** The back link for a `from` search param, or `null` when it names no known origin. */
export function backTargetFor(from: string | readonly string[] | undefined): BackTarget | null {
  const origin = typeof from === 'string' ? from : from?.[0]
  return (origin === undefined ? undefined : ORIGINS.get(origin)) ?? null
}
