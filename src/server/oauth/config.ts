import { API_V1_PATH } from '@/lib/api-v1/contract'
import { SITE_URL } from '@/lib/site-routes'
import type { McpScope } from '@/server/mcp/actor'

// The authorization server's fixed facts (docs/agents/mcp-oauth.md). The
// origin is SITE_URL, hardcoded, never read from env. The scope list is typed
// from the MCP actor but not value-imported from it, so a server action that
// reaches this module never reaches src/server/mcp; config.test.ts pins the
// two lists equal.

export const ISSUER = SITE_URL
export const MCP_RESOURCE = `${SITE_URL}/api/mcp`
/** The phone app's API: the app's one resource (docs/agents/api-v1.md). */
export const API_RESOURCE = `${SITE_URL}${API_V1_PATH}`

/** The longest client id stored: `oauth_clients_id_length`, so a CIMD URL too. */
export const MAX_CLIENT_ID_LENGTH = 255

export const OAUTH_SCOPES: readonly McpScope[] = Object.freeze([
  'cybond.read',
  'cybond.write',
  'cybond.checkins',
] as const)

/** Every grant holds it: the consent screen shows it ticked and locked (Q3). */
export const ALWAYS_GRANTED_SCOPE: McpScope = 'cybond.read'

const SCOPE_SEPARATOR = /\s+/

function isOAuthScope(value: string): value is McpScope {
  return (OAUTH_SCOPES as readonly string[]).includes(value)
}

/**
 * A `scope` parameter as the scopes it asks for, in canonical order, always
 * with `cybond.read`. Absent or blank asks for all three (Q3). Any unknown
 * scope answers null (`invalid_scope`).
 */
export function parseScopeParam(value: string | null): McpScope[] | null {
  const asked = (value ?? '').trim()
  if (asked === '') return [...OAUTH_SCOPES]
  const names = asked.split(SCOPE_SEPARATOR)
  if (!names.every(isOAuthScope)) return null
  const wanted = new Set<string>([ALWAYS_GRANTED_SCOPE, ...names])
  return OAUTH_SCOPES.filter((scope) => wanted.has(scope))
}

/** Scopes as the space-delimited `scope` value of a token response. */
export function scopeString(scopes: readonly McpScope[]): string {
  return scopes.join(' ')
}

/**
 * A `resource` as compared: scheme and host lowercased and a default port
 * dropped (the URL parser's own normalisation); the path is kept as sent.
 * Null for a value that is not an absolute URL or carries a fragment (RFC
 * 8707 §2).
 */
export function normaliseResource(raw: string): string | null {
  if (raw.includes('#')) return null
  try {
    return new URL(raw).href
  } catch {
    return null
  }
}

/** Whether a `resource` parameter names /api/mcp, as normalised (both endpoints check it). */
export function isMcpResource(raw: string): boolean {
  return normaliseResource(raw) === MCP_RESOURCE
}
