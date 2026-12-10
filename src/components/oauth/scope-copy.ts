import type { McpScope } from '@/server/mcp/actor'

// The MCP scopes in plain words, in canonical order: one source for the
// consent screen and Settings → Connected apps, so what a person approved
// reads the same where they review it. Pure: safe in client bundles.

export interface ScopeCopy {
  readonly scope: McpScope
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
]

/** The copy for the scopes given, in canonical order; unknown names are dropped. */
export function scopeCopyOf(scopes: readonly string[]): readonly ScopeCopy[] {
  return SCOPE_COPY.filter(({ scope }) => scopes.includes(scope))
}
