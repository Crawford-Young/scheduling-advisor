import {
  Calendar,
  ClipboardCheck,
  Goal,
  LayoutTemplate,
  ListChecks,
  MessageSquare,
  Settings,
  User,
  Users,
  type LucideIcon,
} from 'lucide-react'

/**
 * The app's five primary destinations, the one list behind the sidebar, the
 * phone tab bar and the first entries of global search (company-ops#31
 * track 1b). Profile and Tokens live under Me, and phones reach Settings,
 * Templates and the daily check-in there too; Chat lands on Reflections (the conversation
 * list, owner ruling) and stays current in every chat; finding people under
 * Friends.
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
    label: 'Chat',
    href: '/reflections',
    icon: MessageSquare,
    keywords: ['cy', 'reflections', 'conversations', 'history'],
  },
  {
    label: 'Friends',
    href: '/friends',
    icon: Users,
    keywords: ['people', 'users', 'find', 'requests', 'friendships'],
  },
  { label: 'Me', href: '/me', icon: User, keywords: ['account', 'profile', 'sign out'] },
]

/**
 * Goals (cybond-specs#39) is a sidebar-only destination: the phone tab bar
 * keeps its five tabs, and phones reach Goals through a row on Me.
 */
export const GOALS_NAV: AppNavItem = {
  label: 'Goals',
  href: '/goals',
  icon: Goal,
  keywords: ['targets', 'progress', 'measures', 'weight', 'distance', 'track'],
}

/**
 * The daily check-in (#804), its own page: sidebar-only like Goals, reached on
 * phones through a row on Me.
 */
export const CHECK_IN_NAV: AppNavItem = {
  label: 'Daily check-in',
  href: '/check-in',
  icon: ClipboardCheck,
  keywords: ['check in', 'today', 'reflection', 'rating', 'did', 'day'],
}

/**
 * Templates (#828), the person's own event templates: sidebar-only, right
 * after Events; phones reach it through a row on Me.
 */
export const TEMPLATES_NAV: AppNavItem = {
  label: 'Templates',
  href: '/templates',
  icon: LayoutTemplate,
  keywords: ['event templates', 'presets', 'reuse', 'my templates'],
}

/** Settings (#804): sidebar-only, last; phones reach it through a row on Me. */
export const SETTINGS_NAV: AppNavItem = {
  label: 'Settings',
  href: '/settings',
  icon: Settings,
  keywords: ['preferences', 'account', 'calendar', 'integrations', 'profile'],
}

const EXTRA_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  '/reflections': ['/chat'],
  '/me': ['/tokens', SETTINGS_NAV.href, CHECK_IN_NAV.href, TEMPLATES_NAV.href],
}

/** Sidebar-only pages: the sidebar lights their own entry, never Me's. */
const SIDEBAR_OWN = [SETTINGS_NAV.href, CHECK_IN_NAV.href, TEMPLATES_NAV.href]

function ownEntry(item: AppNavItem): AppNavLink {
  return { ...item, activePrefixes: [item.href] }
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

/**
 * The sidebar's entries: navItemsFor plus the sidebar-only Templates, Goals
 * and Daily check-in after Events, and Settings last. Me gives up the paths
 * those own.
 */
export function sidebarNavFor(username: string | null): readonly AppNavLink[] {
  const items = navItemsFor(username).map((item) => ({
    ...item,
    activePrefixes: item.activePrefixes.filter((prefix) => !SIDEBAR_OWN.includes(prefix)),
  }))
  const at = items.findIndex((item) => item.href === '/events') + 1
  return [
    ...items.slice(0, at),
    ownEntry(TEMPLATES_NAV),
    ownEntry(GOALS_NAV),
    ownEntry(CHECK_IN_NAV),
    ...items.slice(at),
    ownEntry(SETTINGS_NAV),
  ]
}
