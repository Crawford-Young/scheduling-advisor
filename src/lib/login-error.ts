/** The person closed Google's page or said no: they know, so nothing is said. */
const DECLINED = 'access_denied'

const MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    'account_not_linked',
    'An account with this email address already exists, and it does not use this Google account. Sign in the way you did before.',
  ],
  [
    'email_not_verified',
    'Google has not verified this email address yet. Verify it with Google, then try again.',
  ],
])

const FALLBACK = "We couldn't sign you in. Please try again."

/**
 * What the login page says about its `?error=` code. The code comes from the
 * address bar, so it only ever picks one of these sentences.
 */
export function loginErrorMessage(code: string | readonly string[] | undefined): string | null {
  if (typeof code !== 'string' || code === '' || code === DECLINED) return null
  return MESSAGES.get(code) ?? FALLBACK
}
