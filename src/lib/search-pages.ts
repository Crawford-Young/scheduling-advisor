export interface PageSearchEntry {
  readonly label: string
  readonly route: string
  readonly keywords: readonly string[]
}

export const PAGE_INDEX: readonly PageSearchEntry[] = [
  { label: 'Calendar', route: '/calendar', keywords: ['week', 'schedule', 'events'] },
  { label: 'Habits', route: '/habits', keywords: ['tracking', 'sessions', 'activities'] },
  { label: 'Reflections', route: '/reflections', keywords: ['chat', 'conversations', 'cy'] },
  { label: 'People', route: '/feed', keywords: ['people', 'search', 'users', 'social'] },
  { label: 'Friends', route: '/friends', keywords: ['requests', 'friendships'] },
  { label: 'Tokens', route: '/tokens', keywords: ['balance', 'billing', 'plan'] },
  { label: 'Settings', route: '/settings', keywords: ['preferences', 'account', 'calendar'] },
]

export function filterPages(
  query: string,
  entries: readonly PageSearchEntry[],
): readonly PageSearchEntry[] {
  const q = query.trim().toLowerCase()
  if (q === '') return entries
  return entries.filter(
    (page) =>
      page.label.toLowerCase().includes(q) || page.keywords.some((keyword) => keyword.includes(q)),
  )
}
