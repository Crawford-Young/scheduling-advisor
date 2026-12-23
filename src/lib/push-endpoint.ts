// Which push services a device's endpoint may belong to. The server POSTs to
// the stored endpoint (web-push), so it is checked when a device is saved and
// again just before a send. Pure and dependency-free, so the client can import it.

/** `subscribeToPush`'s error for an endpoint `isAllowedPushEndpoint` refuses. */
export const UNSUPPORTED_PUSH_SERVICE = 'Unsupported push service'

/** Chrome and other Chromium browsers; Firefox. */
const EXACT_HOSTS: ReadonlySet<string> = new Set([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
])

/** Safari; Edge. Each hands out subdomains, never the bare domain. */
const PARENT_DOMAINS = ['push.apple.com', 'notify.windows.com'] as const

/** URL parsing also lets empty labels and characters like `_` and `*` through. */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function isSubdomainOf(hostname: string, parent: string): boolean {
  const suffix = `.${parent}`
  if (!hostname.endsWith(suffix)) return false
  return hostname
    .slice(0, -suffix.length)
    .split('.')
    .every((label) => DNS_LABEL.test(label))
}

function parseUrl(endpoint: string): URL | undefined {
  try {
    return new URL(endpoint)
  } catch {
    return undefined
  }
}

/**
 * True for an https URL on a known push service, on the default port and with
 * no credentials. The text must also be exactly what it parses to, with no
 * fragment: web-push parses it again to connect, and any parser reads a
 * normalized URL the same way. Browsers hand out endpoints in that form, so
 * upper case, backslashes, stray whitespace and the like are refused.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  const url = parseUrl(endpoint)
  if (!url || url.href !== endpoint || endpoint.includes('#')) return false
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false
  return (
    EXACT_HOSTS.has(url.hostname) ||
    PARENT_DOMAINS.some((parent) => isSubdomainOf(url.hostname, parent))
  )
}

/** The one part of an endpoint that may be logged: the whole is a capability URL. */
export function pushEndpointHost(endpoint: string): string | undefined {
  return parseUrl(endpoint)?.hostname
}
