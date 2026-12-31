import { z } from 'zod'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { SITE_URL } from '@/lib/site-routes'

// Site blocking's shared rules (#841, docs/agents/site-blocking.md): what a
// blocked site and the event titles that unblock it may be, how titles are
// compared, and the shape the extension is answered with. Pure: safe in client
// bundles and in the extension, so it never imports `@/db` or a server module.

/** Most sites one person can block. Enforced in the insert, not the table. */
export const MAX_SITE_RULES = 100
/** Most event titles that can unblock one site. */
export const MAX_RULE_TITLES = 20
/** Longest host name DNS allows. Also a CHECK on the table. */
const MAX_DOMAIN_LENGTH = 253
/** A pasted URL longer than this is refused before it is parsed. */
const MAX_RAW_SITE_LENGTH = 2048

export const SITE_EMPTY_ERROR = 'Enter a site'
export const SITE_INVALID_ERROR = 'Enter a site like example.com'
export const SITE_OWN_ERROR = "Cybond itself can't be blocked"
export const SITE_DUPLICATE_ERROR = 'This site is already on your list'
export const SITE_CAP_ERROR = `You can block up to ${MAX_SITE_RULES} sites`
export const RULE_TITLE_EMPTY_ERROR = 'Enter an event title'
export const RULE_TITLE_TOO_LONG_ERROR = `Keep each title to ${MAX_TITLE_LENGTH} characters or fewer`
/** The titles stored now, with the change made, are more than a site may have. */
export const SITE_RULE_FULL_ERROR =
  'This site has changed, and your titles no longer fit in it. Nothing was saved. Reload the page.'
export const RULE_TITLES_CAP_ERROR = `List up to ${MAX_RULE_TITLES} event titles`

/** One blocked site as its owner's settings see it. */
export interface SiteRule {
  readonly id: string
  readonly domain: string
  /** Events with one of these titles unblock the site; none keeps it always blocked. */
  readonly titles: readonly string[]
}

export type SiteRuleErrorCode =
  | 'unauthorized'
  | 'rate_limited'
  | 'invalid'
  | 'not_found'
  | 'duplicate'
  | 'cap'
  /** Failed before any write. */
  | 'unsaved'
  /** A write failed: it may be stored. */
  | 'failed'

export interface SiteRuleFailure {
  readonly error: string
  readonly code: SiteRuleErrorCode
}

interface SiteRuleSaved {
  readonly data: SiteRule
}
interface SiteRuleRemoved {
  readonly data: { readonly id: string }
}

/** What `addSiteRule` and `saveSiteRuleChanges` answer. */
export type SaveSiteRuleResult = SiteRuleSaved | SiteRuleFailure
/** What `removeSiteRule` answers. */
export type RemoveSiteRuleResult = SiteRuleRemoved | SiteRuleFailure

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const WEB_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:'])
const WWW = 'www.'
/**
 * Endings under which others hold their own domains: these seven plus a two-letter
 * country, `co.uk` for one. Others (`me.uk`, `or.jp`) are not recognised: no suffix list here.
 */
const SHARED_ENDING = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/
/** Two labels or more, each 1 to 63 letters, digits and inner hyphens; the last not all digits. */
const DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?!\d+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const OWN_HOST = new URL(SITE_URL).hostname

function parsedUrl(text: string): URL | null {
  try {
    return new URL(SCHEME.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
}

/**
 * The host without its leading `www.`, however often it is repeated, so reading
 * the result again changes nothing. It stays where only an ending would be left.
 */
function withoutWww(host: string): string {
  if (!host.startsWith(WWW)) return host
  const bare = host.slice(WWW.length)
  return bare.includes('.') && !SHARED_ENDING.test(bare) ? withoutWww(bare) : host
}

/**
 * The bare host name a typed site or pasted URL names (lower case, punycode, no
 * `www.`), or null when it names no public domain. `URL` does the reading:
 * every spelling of an IP address comes back as one, and is refused.
 */
function domainOf(text: string): string | null {
  const url = parsedUrl(text)
  if (url === null || !WEB_SCHEMES.has(url.protocol)) return null
  if (url.username !== '' || url.password !== '') return null
  const host = url.hostname.replace(/\.$/, '')
  if (host.length > MAX_DOMAIN_LENGTH || !DOMAIN.test(host)) return null
  return withoutWww(host)
}

/** Cybond's own host, a name under it, or a domain that holds it (subdomains are blocked too). */
function coversOwnHost(domain: string): boolean {
  return domain === OWN_HOST || domain.endsWith(`.${OWN_HOST}`) || OWN_HOST.endsWith(`.${domain}`)
}

/** A site as typed or pasted, read as the domain to block. */
export const siteDomainSchema = z.string().transform((raw, ctx) => {
  const text = raw.trim()
  const refuse = (message: string): typeof z.NEVER => {
    ctx.addIssue({ code: 'custom', message })
    return z.NEVER
  }
  if (text === '') return refuse(SITE_EMPTY_ERROR)
  const domain = text.length > MAX_RAW_SITE_LENGTH ? null : domainOf(text)
  if (domain === null) return refuse(SITE_INVALID_ERROR)
  return coversOwnHost(domain) ? refuse(SITE_OWN_ERROR) : domain
})

/** How titles are compared: the whole title, case and the spaces around it aside. */
export function titleKey(title: string): string {
  return title.trim().normalize('NFC').toLowerCase()
}

const ruleTitleSchema = z
  .string()
  .trim()
  .min(1, RULE_TITLE_EMPTY_ERROR)
  .max(MAX_TITLE_LENGTH, RULE_TITLE_TOO_LONG_ERROR)

/** The titles in order, the first of each `titleKey` kept. */
function distinctTitles(titles: readonly string[]): string[] {
  const seen = new Set<string>()
  return titles.filter((title) => {
    const key = titleKey(title)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const ruleTitlesSchema = z
  .array(ruleTitleSchema)
  .max(MAX_RULE_TITLES, RULE_TITLES_CAP_ERROR)
  .transform(distinctTitles)

const ruleShape = { site: siteDomainSchema, titles: ruleTitlesSchema }

const storedRuleSchema = z.object({
  id: z.string(),
  // As it would be written: a stored value the cleaning would change is no domain.
  domain: z.string().refine((domain) => siteDomainSchema.safeParse(domain).data === domain),
  titles: ruleTitlesSchema,
})

/**
 * A stored row as a rule, or null for one the settings could not have written:
 * the table takes any lower-case text as a domain and any list as titles, and
 * one such row must not fail the rest of an answer.
 */
export function storedSiteRule(row: unknown): SiteRule | null {
  return storedRuleSchema.safeParse(row).data ?? null
}

/** What the settings dialog sends: the site as typed, and the titles that unblock it. */
export interface SiteRuleFields {
  readonly site: string
  readonly titles: readonly string[]
}

export const addSiteRuleSchema = z.strictObject(ruleShape)
/** What an edit changes; a whole rule, as an older page sends, is refused. */
export const siteRuleChangesSchema = z.strictObject({
  id: z.uuid(),
  site: siteDomainSchema.optional(),
  titles: z.strictObject({ added: ruleTitlesSchema, removed: ruleTitlesSchema }).optional(),
})
export const removeSiteRuleSchema = z.strictObject({ id: z.uuid() })

/** Titles put on and taken off a rule. */
export interface RuleTitleChanges {
  readonly added: readonly string[]
  readonly removed: readonly string[]
}

/** What an edit changes in a rule: what it does not name keeps what is stored. */
export interface SiteRuleChanges {
  readonly site?: string
  readonly titles?: RuleTitleChanges
}

/** What was changed in the dialog since it opened on `opened`. */
export function changedSiteRule(typed: SiteRuleFields, opened: SiteRule): SiteRuleChanges {
  // By spelling, so a title typed again in other capitals is shown as typed.
  const added = typed.titles.filter((title) => !opened.titles.includes(title))
  const removed = opened.titles.filter((title) => !typed.titles.includes(title))
  return {
    ...(siteDomainSchema.safeParse(typed.site).data === opened.domain ? {} : { site: typed.site }),
    ...(added.length + removed.length === 0 ? {} : { titles: { added, removed } }),
  }
}

/** The titles stored now with the change made, or null when they are too many. */
export function mergeRuleTitles(
  { added, removed }: RuleTitleChanges,
  stored: readonly string[],
): readonly string[] | null {
  const off = new Set(removed.map(titleKey))
  const merged = distinctTitles([...stored.filter((title) => !off.has(titleKey(title))), ...added])
  return merged.length > MAX_RULE_TITLES ? null : merged
}

interface TitlesAdded {
  readonly titles: readonly string[]
}
interface TitleRefused {
  readonly error: string
}

/** `titles` with one more, cleaned; unchanged when it is there already, or why it can't be added. */
export function addRuleTitle(titles: readonly string[], title: string): TitlesAdded | TitleRefused {
  const parsed = ruleTitlesSchema.safeParse([title])
  if (!parsed.success) return { error: parsed.error.issues[0]!.message }
  const next = distinctTitles([...titles, ...parsed.data])
  return next.length > MAX_RULE_TITLES ? { error: RULE_TITLES_CAP_ERROR } : { titles: next }
}

/** A stretch of time the sites listing its title are open. */
export interface UnblockWindow {
  /** ISO instants. */
  readonly start: string
  readonly end: string
  /** The event's title; it matches a rule's by `titleKey`. */
  readonly title: string
}

/** One blocked site as the extension sees it: no id. */
interface BlockedSite {
  readonly domain: string
  readonly titles: readonly string[]
}

/** Everything `GET /api/site-blocking` answers. */
export interface BlockedSites {
  readonly rules: readonly BlockedSite[]
  /** The next 24 hours' windows, earliest first. */
  readonly windows: readonly UnblockWindow[]
}

const blockedSiteShape = { domain: z.string(), titles: z.array(z.string()).readonly() }
const windowShape = { start: z.iso.datetime(), end: z.iso.datetime(), title: z.string() }

/** `BlockedSites` as sent: strict, so no other field can be added to it. */
export const blockedSitesSchema = z.strictObject({
  rules: z.array(z.strictObject(blockedSiteShape)).readonly(),
  windows: z.array(z.strictObject(windowShape)).readonly(),
})

/**
 * `BlockedSites` as the extension reads it: a field it does not know is left
 * out, so an installed copy still reads the answer once a field is added.
 */
export const readableBlockedSitesSchema = z.object({
  rules: z.array(z.object(blockedSiteShape)).readonly(),
  windows: z.array(z.object(windowShape)).readonly(),
})
