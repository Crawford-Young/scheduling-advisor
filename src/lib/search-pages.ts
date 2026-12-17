import {
  APP_NAV,
  CHECK_IN_NAV,
  GOALS_NAV,
  SETTINGS_NAV,
  TEMPLATES_NAV,
  type AppNavItem,
} from '@/lib/app-nav'

export interface PageSearchEntry {
  readonly label: string
  readonly route: string
  readonly keywords: readonly string[]
}

function pageEntry({ label, href, keywords }: AppNavItem): PageSearchEntry {
  return { label, route: href, keywords }
}

// The five nav destinations first, from the one nav list, then the
// sidebar-only Templates, Goals and Daily check-in, Tokens (under Me) and Settings.
export const PAGE_INDEX: readonly PageSearchEntry[] = [
  ...APP_NAV.map(pageEntry),
  pageEntry(TEMPLATES_NAV),
  pageEntry(GOALS_NAV),
  pageEntry(CHECK_IN_NAV),
  { label: 'Tokens', route: '/tokens', keywords: ['balance', 'billing', 'plan'] },
  pageEntry(SETTINGS_NAV),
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
