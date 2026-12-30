import type { Notice } from '@/data/session-store'

import { noticeText } from './notice-text'

const CASES: readonly (readonly [string, Notice, string])[] = [
  ['ended', { kind: 'ended' }, 'You were signed out. Sign in again.'],
  [
    'signed out here only',
    { kind: 'signed_out', revoked: false, wiped: true },
    'You are signed out on this phone, but Cybond could not be reached. To end the connection there too, open Cybond in a browser and go to Settings, Connected apps.',
  ],
  [
    'data left on the phone',
    { kind: 'signed_out', revoked: true, wiped: false },
    'You are signed out, but some of your data could not be removed from this phone. Close Cybond and open it again. If you are still signed in then, sign out again.',
  ],
  [
    'both',
    { kind: 'signed_out', revoked: false, wiped: false },
    'You are signed out on this phone, but Cybond could not be reached. To end the connection there too, open Cybond in a browser and go to Settings, Connected apps. Some of your data could not be removed from this phone. Close Cybond and open it again. If you are still signed in then, sign out again.',
  ],
  [
    'refused',
    { kind: 'refused' },
    'You did not allow the connection, so you are not signed in. To use your own calendar, sign in again and allow it.',
  ],
  [
    'offline',
    { kind: 'offline' },
    'Cybond could not be reached. Check your internet connection, then sign in again.',
  ],
  ['busy', { kind: 'busy' }, 'Cybond is busy right now. Wait a minute, then sign in again.'],
  [
    'busy for a few seconds',
    { kind: 'busy', retryAfterSec: 5 },
    'Cybond is busy right now. Wait a minute, then sign in again.',
  ],
  [
    'busy for longer',
    { kind: 'busy', retryAfterSec: 61 },
    'Cybond is busy right now. Wait 2 minutes, then sign in again.',
  ],
  ['try again', { kind: 'try_again' }, 'That sign-in did not go through. Sign in again.'],
  [
    'storage',
    { kind: 'storage' },
    'This phone could not store your sign-in, or could not remove something left from before. Restart the phone, then sign in again.',
  ],
  [
    'no browser',
    { kind: 'no_browser' },
    'No browser opened. Check that this phone has one, then sign in again.',
  ],
]

it.each(CASES)('says what happened and what to do next: %s', (_name, notice, text) => {
  expect(noticeText(notice)).toBe(text)
})
