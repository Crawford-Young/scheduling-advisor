import { Calendar, ListChecks, MessageSquare, User, Users, type LucideIcon } from 'lucide-react'

/**
 * The app's five primary destinations, the one list behind the sidebar, the
 * phone tab bar and the first entries of global search (company-ops#31
 * track 1b). Profile, Tokens and Settings live under Me; Cy opens a chat and
 * Reflections (past conversations) sits under it; finding people under Friends.
 */
export interface AppNavItem {
  readonly label: string
  readonly href: string
  readonly icon: LucideIcon
  readonly keywords: readonly string[]
}

export interface AppNavLink extends AppNavItem {
  /** Paths (and everything below them) on which this entry reads as current. */
  readonly activePrefixes: readonly string[]
}

export const APP_NAV: readonly AppNavItem[] = [
  {
    label: 'Calendar',
    href: '/calendar',
    icon: Calendar,
    keywords: ['week', 'schedule', 'events'],
  },
  {
    label: 'Events',
    href: '/events',
    icon: ListChecks,
    keywords: ['habits', 'series', 'tracking', 'streaks', 'sessions', 'activities'],
  },
  {
    label: 'Cy',
    href: '/chat',
    icon: MessageSquare,
    keywords: ['reflections', 'chat', 'conversations', 'history'],
  },
  {
    label: 'Friends',
    href: '/friends',
    icon: Users,
    keywords: ['people', 'users', 'find', 'requests', 'friendships'],
  },
  { label: 'Me', href: '/me', icon: User, keywords: ['account', 'profile', 'sign out'] },
]

const EXTRA_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  '/chat': ['/reflections'],
  '/me': ['/tokens', '/settings'],
}

/** APP_NAV with each entry's active prefixes; Me also owns the member's own profile. */
export function navItemsFor(username: string | null): readonly AppNavLink[] {
  return APP_NAV.map((item) => {
    const extra = EXTRA_PREFIXES[item.href] ?? []
    const own = item.href === '/me' && username ? [`/u/${username}`] : []
    return { ...item, activePrefixes: [item.href, ...extra, ...own] }
  })
}

/** True when `pathname` is one of `prefixes` or sits below one (segment-aware). */
export function isNavPathActive(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}
