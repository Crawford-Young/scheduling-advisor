import type { OAuthScope } from '@/server/oauth/config'

// The scopes in plain words, the MCP ones first in canonical order: one source for the
// consent screen and Settings → Connected apps, so what a person approved
// reads the same where they review it. Pure: safe in client bundles.

export interface ScopeCopy {
  readonly scope: OAuthScope
  readonly title: string
  readonly detail: string
}

export const SCOPE_COPY: readonly ScopeCopy[] = [
  {
    scope: 'cybond.read',
    title: 'See your calendar.',
    detail: 'Your events (including private ones), habits and series.',
  },
  {
    scope: 'cybond.write',
    title: 'Change your calendar.',
    detail: 'Add, move and delete events. It can never change or delete a fixed event.',
  },
  {
    scope: 'cybond.checkins',
    title: 'Log check-ins and day ratings.',
    detail: 'Say whether you did an event, and rate your days. It can also see your day ratings.',
  },
  {
    scope: 'blocker:read',
    title: 'See your site blocking list.',
    detail:
      'The sites you block and the start, end and title of the events that unblock them, for the next 24 hours.',
  },
  {
    scope: 'app:use',
    title: 'Use your calendar, check-ins and friends.',
    detail:
      'See your events (including private ones), session plans and habits, add, change and delete events, and log check-ins. See your friends and what they share with you, answer friend requests, and remove friends. Talk with Cy and read your chats with it, which uses your Cy tokens.',
  },
]

/** The copy for the scopes given, in canonical order; unknown names are dropped. */
export function scopeCopyOf(scopes: readonly string[]): readonly ScopeCopy[] {
  return SCOPE_COPY.filter(({ scope }) => scopes.includes(scope))
}
