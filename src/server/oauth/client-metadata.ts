import { isReservedRedirect } from './first-party-clients'
import { isAllowedRedirectUri, redirectHostOf } from './redirect-uri'
import type { ClientMetadata } from './store'

// What a client may register (design §2.2, §10, docs/agents/mcp-oauth.md),
// shared by DCR requests and CIMD documents. A plain server-only module.

export const MAX_CLIENT_NAME_LENGTH = 80
export const MAX_REDIRECT_URIS = 5
const MAX_CLIENT_URI_LENGTH = 2048

/** Line breaks and tabs, C1's NEL and the Unicode line/paragraph separators: read as a space. */
const LINE_CHARS = /[\t\n\v\f\r\u0085\u2028\u2029]/g
/**
 * Never shown: C0/C1 controls and DEL, zero-width characters and bidi marks,
 * bidi embeddings and overrides, isolates, invisible operators, the BOM. A
 * name cannot reorder how it renders or hide characters.
 */
const INVISIBLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
const WHITESPACE_RUN = /\s+/g

/** The registration fields this module checks, as a DCR request or CIMD document names them. */
export interface RawClientMetadata {
  readonly client_name?: string
  readonly redirect_uris: readonly string[]
  readonly client_uri?: string
}

export type ClientMetadataError = 'invalid_redirect_uri' | 'invalid_client_metadata'

export type CheckedClientMetadata =
  | { readonly ok: true; readonly metadata: ClientMetadata }
  | { readonly ok: false; readonly error: ClientMetadataError }

/** A client name as the consent screen may show it: one line, no invisible or bidi characters. */
export function sanitizeClientName(raw: string): string {
  return raw
    .replace(LINE_CHARS, ' ')
    .replace(INVISIBLE_CHARS, '')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
}

function isAllowedClientUri(uri: string): boolean {
  if (uri.length > MAX_CLIENT_URI_LENGTH) return false
  try {
    const url = new URL(uri)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

/**
 * The metadata to store, or the RFC 7591 error: one to five redirect URIs,
 * every one allowed (§10) and none on the ground of Cybond's own clients; a cleaned name of
 * at most 80 characters, or the first redirect host (cut to 80) when none is
 * left; an https `client_uri`.
 */
export function checkedClientMetadata(raw: RawClientMetadata): CheckedClientMetadata {
  const uris = raw.redirect_uris
  const [firstUri] = uris
  if (
    firstUri === undefined ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every(isAllowedRedirectUri) ||
    uris.some(isReservedRedirect)
  ) {
    return { ok: false, error: 'invalid_redirect_uri' }
  }
  const name = sanitizeClientName(raw.client_name ?? '')
  const clientUri = raw.client_uri ?? null
  if ([...name].length > MAX_CLIENT_NAME_LENGTH)
    return { ok: false, error: 'invalid_client_metadata' }
  if (clientUri !== null && !isAllowedClientUri(clientUri)) {
    return { ok: false, error: 'invalid_client_metadata' }
  }
  return {
    ok: true,
    metadata: {
      clientName:
        name === ''
          ? [...redirectHostOf(firstUri)].slice(0, MAX_CLIENT_NAME_LENGTH).join('')
          : name,
      redirectUris: [...uris],
      clientUri,
    },
  }
}
