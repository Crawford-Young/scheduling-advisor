import { titleKey, type BlockedSites } from '@/lib/site-blocking'
import { PAUSE_MS } from './config'

// When a listed site is open, from the last answer and a clock alone. A window
// holds its start and not its end: at the end the site is blocked again.

type Site = BlockedSites['rules'][number]

export type SiteStatus =
  /** No event title opens it. */
  | { readonly kind: 'always' }
  | { readonly kind: 'open'; readonly until: number }
  | { readonly kind: 'waiting'; readonly opensAt: number; readonly title: string }
  /** It has titles, but no window the extension knows of opens it. */
  | { readonly kind: 'closed' }

interface Span {
  readonly start: number
  readonly end: number
  readonly title: string
}

/** The windows that open `site`, earliest first. */
function spansOf(list: BlockedSites, site: Site): Span[] {
  const titles = new Set(site.titles.map(titleKey))
  return list.windows
    .filter(({ title }) => titles.has(titleKey(title)))
    .map(({ start, end, title }) => ({ start: Date.parse(start), end: Date.parse(end), title }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => a.start - b.start)
}

export function siteStatus(list: BlockedSites, site: Site, now: number): SiteStatus {
  if (site.titles.length === 0) return { kind: 'always' }
  const spans = spansOf(list, site)
  // Windows that overlap or touch are one stretch of open time.
  const until = spans.reduce(
    (end, span) => (span.start <= end ? Math.max(end, span.end) : end),
    now,
  )
  if (until > now) return { kind: 'open', until }
  const next = spans.find(({ start }) => start > now)
  if (next === undefined) return { kind: 'closed' }
  return { kind: 'waiting', opensAt: next.start, title: next.title }
}

/** The next moment a window starts or ends, or null when none is ahead. */
export function nextEdge(list: BlockedSites, now: number): number | null {
  const ahead = list.windows
    .flatMap(({ start, end }) => [Date.parse(start), Date.parse(end)])
    .filter((edge) => edge > now)
  return ahead.length === 0 ? null : Math.min(...ahead)
}

export function isUnder(host: string, domain: string): boolean {
  return host.endsWith(`.${domain}`)
}

/** The listed site that covers `host`: of two that do, the longer, more specific name. */
export function blockingRule(list: BlockedSites, host: string): Site | undefined {
  return list.rules
    .filter(({ domain }) => host === domain || isUnder(host, domain))
    .sort((a, b) => b.domain.length - a.domain.length)[0]
}

/** Whether a stored pause runs. A clock set back must not stretch it past its own length. */
export function pauseActive(pausedUntil: number | null, now: number): boolean {
  return pausedUntil !== null && now < pausedUntil && pausedUntil <= now + PAUSE_MS
}
