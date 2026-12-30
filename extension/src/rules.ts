import type { BlockedSites } from '@/lib/site-blocking'
import type { Rule, RuleCondition } from './chrome-api'
import { isUnder } from './schedule'

// The browser's own request rules (declarativeNetRequest) for the sites blocked
// right now. The browser applies them without telling the extension.
//
// Showing the extension's page needs access to the site, which the person gives
// per site on the options page. Without it a `redirect` rule does nothing at
// all, so such a site gets a plain `block`, and the browser's own error page.

const PAGE = ['main_frame']
/** What a page asks for once it is open. */
const PAGE_REQUESTS = [
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
]
const PRIORITY = 1
/** Far above the ids of the rules for sites, which count up from 1. */
export const PAUSE_RULE_ID = 1_000_000

/** Lets every request through, over whatever else blocks it. */
export const PAUSE_RULE: Rule = {
  id: PAUSE_RULE_ID,
  priority: PRIORITY + 1,
  action: { type: 'allow' },
  condition: { resourceTypes: [...PAGE, ...PAGE_REQUESTS] },
}

/** The blocked page for a site. It carries the listed name, never the address asked for. */
export function blockedPagePath(domain: string): string {
  return `/blocked.html?site=${encodeURIComponent(domain)}`
}

/** `blocked` are the listed sites to block now; `allowed` those the extension may redirect. */
export function siteRules(
  list: BlockedSites,
  blocked: readonly string[],
  allowed: ReadonlySet<string>,
): Rule[] {
  const rules: Rule[] = []
  const add = (action: Rule['action'], condition: RuleCondition): void => {
    rules.push({ id: rules.length + 1, priority: PRIORITY, action, condition })
  }
  for (const domain of blocked) {
    // A listed site under this one has its own titles, so its own rule decides.
    const under = list.rules.map((site) => site.domain).filter((name) => isUnder(name, domain))
    const page = {
      requestDomains: [domain],
      ...(under.length > 0 && { excludedRequestDomains: under }),
      resourceTypes: PAGE,
    }
    if (allowed.has(domain)) {
      add({ type: 'redirect', redirect: { extensionPath: blockedPagePath(domain) } }, page)
      continue
    }
    add({ type: 'block' }, page)
    // A site with its own service worker can answer a page load before any rule
    // sees it. With these its page can load nothing more.
    add(
      { type: 'block' },
      {
        initiatorDomains: [domain],
        ...(under.length > 0 && { excludedInitiatorDomains: under }),
        resourceTypes: PAGE_REQUESTS,
      },
    )
  }
  return rules
}
