import { createHash } from 'node:crypto'
import {
  BLOCKER_RESOURCE,
  BLOCKER_SCOPE,
  MCP_RESOURCE,
  isMcpResource,
  normaliseResource,
  parseScopeParam,
  type OAuthScope,
} from './config'
import { isRegisteredRedirect } from './redirect-uri'
import type { OAuthClient } from './store'

// Cybond's own browser extension, the one client this server knows without a
// registration (#841, docs/agents/site-blocking.md). A plain server-only
// module. WHICH CLIENT ASKS decides the world it gets: the extension gets
// `blocker:read` on the site blocking endpoint and nothing else; every other
// client gets the calendar scopes on /api/mcp and nothing else. No request can
// name both, and tokens.ts holds a refresh to its token's client, resource and
// scopes. Public client: PKCE like every other, no secret.

/**
 * The extension's public key: the manifest's `key`, which pins its id. No
 * private key is kept or needed: before the first store upload the store's own
 * public key replaces this one (extension/README.md).
 */
export const EXTENSION_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAt9TY8lmETznAHqPSYVBObqI2XT83xoWfmAVSjmcekfu0vFbsGh3O08/boFRDfrFOssH9ksVOVV9zL25/s88Xlwa8yGchayCq0RmL+utTYfuGDwMT0Cn+EuJluBnbwmhuJn8+/8zGYcosB1EjvG6eR2w2FJFMqVA6pz3/y/oH/6PvFtNLh213TZcGFlzzRnu9EnMhXBxxUn4AFugx4i6U2SIGEbhT+6lxReK8B/IU8VRvTnF8KXtAstQnGt0uK97I9xg5924s261getI+mE3EEJrbCSGK8I6UZRAfS01eM6qnkNb5sYr8uuR9KsiWW1L6xMxvZ72AosY4g7ZCeaviTQIDAQAB'

const ID_BYTES = 16
const HEX_RADIX = 16
const FIRST_ID_LETTER = 'a'.charCodeAt(0)

/** A Chrome extension id: sha256 of the DER public key, its first 16 bytes in hex, 0-f as a-p. */
export function extensionIdOf(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest()
  return digest
    .subarray(0, ID_BYTES)
    .toString('hex')
    .replace(/./g, (digit) =>
      String.fromCharCode(FIRST_ID_LETTER + Number.parseInt(digit, HEX_RADIX)),
    )
}

export const EXTENSION_ID = extensionIdOf(EXTENSION_PUBLIC_KEY)

/** The host `chrome.identity` answers for this extension, and for no other. */
const EXTENSION_HOST = `${EXTENSION_ID}.chromiumapp.org`
/** `chrome.identity.getRedirectURL('cybond')` in the extension. */
export const EXTENSION_REDIRECT_URI = `https://${EXTENSION_HOST}/cybond`

/** Neither a DCR id (`dcr_…`) nor a CIMD one (an https URL), so none can be registered as it. */
export const EXTENSION_CLIENT_ID = 'cybond-site-blocker'

/** Answered from here, never from its `oauth_clients` row (which only holds the foreign key). */
export const EXTENSION_CLIENT: OAuthClient = Object.freeze({
  id: EXTENSION_CLIENT_ID,
  kind: 'dcr',
  clientName: 'Cybond Site Blocker',
  redirectUris: Object.freeze([EXTENSION_REDIRECT_URI]),
  clientUri: null,
  metadataExpiresAt: null,
} as const)

function isExtension(clientId: string): boolean {
  return clientId === EXTENSION_CLIENT_ID
}

/** The client this server knows without a registration, or null for any other id. */
export function firstPartyClient(clientId: string): OAuthClient | null {
  return isExtension(clientId) ? EXTENSION_CLIENT : null
}

const TRAILING_DOTS = /\.+$/

/** Whether a redirect is on the extension's host, however it is written: no other client's. */
export function isReservedRedirect(uri: string): boolean {
  try {
    return new URL(uri).hostname.replace(TRAILING_DOTS, '') === EXTENSION_HOST
  } catch {
    return false
  }
}

/**
 * Whether `client` may be sent back to `uri`: on its registered list exactly,
 * and on the extension's host only for the extension (a row stored with it
 * is refused here too).
 */
export function isClientRedirect(client: OAuthClient, uri: string): boolean {
  if (isReservedRedirect(uri) && !isExtension(client.id)) return false
  return isRegisteredRedirect(client.redirectUris, uri)
}

/**
 * The scopes a client's `scope` parameter asks for, or null (`invalid_scope`).
 * The extension must ask for exactly `blocker:read`; every other client goes
 * through `parseScopeParam`, which does not know that scope.
 */
export function scopesAskedBy(clientId: string, value: string | null): OAuthScope[] | null {
  if (!isExtension(clientId)) return parseScopeParam(value)
  return value?.trim() === BLOCKER_SCOPE ? [BLOCKER_SCOPE] : null
}

/** The one resource a client's tokens are for. */
export function resourceOf(clientId: string): string {
  return isExtension(clientId) ? BLOCKER_RESOURCE : MCP_RESOURCE
}

/** Whether a `resource` parameter names the client's own resource, as normalised. */
export function namesResourceOf(clientId: string, raw: string): boolean {
  return isExtension(clientId) ? normaliseResource(raw) === BLOCKER_RESOURCE : isMcpResource(raw)
}
