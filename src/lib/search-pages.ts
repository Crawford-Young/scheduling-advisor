import { APP_NAV, GOALS_NAV } from '@/lib/app-nav'

export interface PageSearchEntry {
  readonly label: string
  readonly route: string
  readonly keywords: readonly string[]
}

// The five nav destinations first, from the one nav list, then the
// sidebar-only Goals and the pages that sit under Me.
export const PAGE_INDEX: readonly PageSearchEntry[] = [
  ...APP_NAV.map(({ label, href, keywords }) => ({ label, route: href, keywords })),
  { label: GOALS_NAV.label, route: GOALS_NAV.href, keywords: GOALS_NAV.keywords },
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
