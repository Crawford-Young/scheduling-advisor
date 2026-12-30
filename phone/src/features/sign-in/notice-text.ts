import type { Notice } from '@/data/session-store'

const SECONDS_PER_MINUTE = 60

const NOT_TOLD =
  'You are signed out on this phone, but Cybond could not be reached. To end the connection there too, open Cybond in a browser and go to Settings, Connected apps.'
const LEFT_BEHIND =
  'could not be removed from this phone. Close Cybond and open it again. If you are still signed in then, sign out again.'

const FAILED = {
  refused:
    'You did not allow the connection, so you are not signed in. To use your own calendar, sign in again and allow it.',
  offline: 'Cybond could not be reached. Check your internet connection, then sign in again.',
  try_again: 'That sign-in did not go through. Sign in again.',
  storage:
    'This phone could not store your sign-in, or could not remove something left from before. Restart the phone, then sign in again.',
  no_browser: 'No browser opened. Check that this phone has one, then sign in again.',
} as const

/** What happened, and what the person can do about it. */
export function noticeText(notice: Notice): string {
  switch (notice.kind) {
    case 'ended':
      return 'You were signed out. Sign in again.'
    case 'signed_out':
      if (notice.wiped) return NOT_TOLD
      return notice.revoked
        ? `You are signed out, but some of your data ${LEFT_BEHIND}`
        : `${NOT_TOLD} Some of your data ${LEFT_BEHIND}`
    case 'busy': {
      const minutes = Math.ceil((notice.retryAfterSec ?? 0) / SECONDS_PER_MINUTE)
      return `Cybond is busy right now. Wait ${minutes > 1 ? `${minutes} minutes` : 'a minute'}, then sign in again.`
    }
    default:
      return FAILED[notice.kind]
  }
}
