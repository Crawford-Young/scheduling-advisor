// Redirect-URI rules (design note §10, docs/agents/mcp-oauth.md). A plain
// server-only module. Every redirect the authorization server sends goes to
// a URI that passed `isAllowedRedirectUri` at registration and is matched
// exactly, as a string, against the registered list.

export const MAX_REDIRECT_URI_LENGTH = 2048

/** RFC 8252 loopback hosts, the only ones plain http may name. */
const LOOPBACK_HOSTNAMES: readonly string[] = ['127.0.0.1', '[::1]', 'localhost']
/** Whitespace, C0/C1 controls, DEL: never in a redirect URI. */
const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/
/** `scheme://authority`: the authority runs to the first `/`, `?` or `#`. */
const AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i

function parsed(uri: string): URL | null {
  try {
    return new URL(uri)
  } catch {
    return null
  }
}

/**
 * True for an https URI, or plain http to a loopback host with any port; no
 * fragment (not even an empty `#`), no userinfo (not even an empty `@`), no
 * whitespace or control character, at most 2048 characters. Every other
 * scheme (javascript:, data:, custom app schemes) is refused; the phone app's
 * own is matched in code (first-party-clients.ts).
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length === 0 || uri.length > MAX_REDIRECT_URI_LENGTH) return false
  if (UNSAFE_CHARS.test(uri) || uri.includes('#')) return false
  const authority = AUTHORITY.exec(uri)?.[1]
  if (!authority || authority.includes('@')) return false
  const url = parsed(uri)
  if (url === null) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname)
}

/** Exact string match against a registered list, and the rules still hold. */
export function isRegisteredRedirect(registered: readonly string[], uri: string): boolean {
  return registered.includes(uri) && isAllowedRedirectUri(uri)
}

/**
 * The host (with any port) the user is sent back to: shown on the consent
 * screen and in Settings. A custom scheme has no host, so it is the scheme:
 * only the phone app has one (app-client.ts).
 */
export function redirectHostOf(uri: string): string {
  const { host, protocol } = new URL(uri)
  return host || protocol.slice(0, -1)
}

export function isLoopbackRedirect(uri: string): boolean {
  const url = new URL(uri)
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.includes(url.hostname)
}
