import { isStaleBuildError } from '@/lib/action-error-notice'
import { isSignedOutActionError } from '@/lib/login-callback'

/**
 * Whether a save that threw may be stored. One turned away because the person was
 * signed out, or because the page is from an older build, stored nothing; after
 * any other error (no answer came) nobody knows.
 */
export function mayBeStored(error: unknown): boolean {
  return !isSignedOutActionError(error) && !isStaleBuildError(error)
}
