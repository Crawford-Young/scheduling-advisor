/** Why a Google sign-in cannot be unlinked, for the page and for a refused press alike. */
export const UNLINK_REFUSALS = {
  email: 'You need Google to sign in. You could not sign in with a code by email.',
  calendar: 'Disconnect Google Calendar first.',
} as const
