import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/** Next announces a navigation by its title, so each signed-in page has its own. */
const TITLES: Readonly<Record<string, string>> = {
  calendar: 'Calendar',
  'chat/[conversationId]': 'Chat',
  'check-in': 'Daily check-in',
  events: 'Events',
  friends: 'Friends',
  goals: 'Goals',
  'goals/new': 'New goal',
  'goals/[goalId]': 'Goal',
  'goals/[goalId]/edit': 'Edit goal',
  me: 'Me',
  reflections: 'Reflections',
  'sessions/[eventId]': 'Session',
  settings: 'Settings',
  templates: 'Templates',
  'templates/browse': 'Browse templates',
  tokens: 'Tokens',
  'u/[username]': 'Profile',
}

describe('signed-in page titles', () => {
  it.each(Object.entries(TITLES))('%s is titled %s', (route, title) => {
    const file = path.join(process.cwd(), 'src/app/(app)', route, 'page.tsx')
    expect(readFileSync(file, 'utf8')).toContain(
      `export const metadata: Metadata = { title: '${title} | Cybond' }`,
    )
  })
})
