/** The person closed Google's page or said no: they know, so nothing is said. */
const DECLINED = 'access_denied'

const SIGN_IN_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    'account_not_linked',
    'An account with this email address already exists, and it does not use this Google account. Sign in the way you did before.',
  ],
  [
    'email_not_verified',
    'Google has not verified this email address yet. Verify it with Google, then try again.',
  ],
])

const LINK_MESSAGES: ReadonlyMap<string, string> = new Map([
  [
    'account_already_linked_to_different_user',
    'That Google account already signs in to another Cybond account. Choose a different one.',
  ],
  [
    'google_already_linked',
    'You already sign in with a Google account. Unlink it before you link another.',
  ],
  [
    'unable_to_link_account',
    'Google was not linked. Your sign-in here may have changed on the way. Try again.',
  ],
  [
    'email_not_verified',
    'Google has not verified the email address of that account yet. Verify it with Google, then try again.',
  ],
])

type ErrorCode = string | readonly string[] | undefined

function messageFor(
  code: ErrorCode,
  messages: ReadonlyMap<string, string>,
  fallback: string,
): string | null {
  if (typeof code !== 'string' || code === '' || code === DECLINED) return null
  return messages.get(code) ?? fallback
}

/**
 * What the login page says about its `?error=` code. The code comes from the
 * address bar, so it only ever picks one of these sentences.
 */
export function loginErrorMessage(code: ErrorCode): string | null {
  return messageFor(code, SIGN_IN_MESSAGES, "We couldn't sign you in. Please try again.")
}

/** The same for Settings → Security, back from linking Google. */
export function googleLinkErrorMessage(code: ErrorCode): string | null {
  return messageFor(code, LINK_MESSAGES, 'Google was not linked. Try again.')
}
