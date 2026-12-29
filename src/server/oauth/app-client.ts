import type { OAuthClient } from './store'

// Cybond's own phone app (cybond-specs#67, docs/agents/api-v1.md): its redirect
// and client. A plain server-only module. What it may ask for is its row of the
// first-party table (first-party-clients.ts). Public client: PKCE like every
// other, no secret.

/** The app's own scheme, a domain in reverse (RFC 8252 §7.1). Android's app id has the same name. */
export const APP_REDIRECT_SCHEME = 'dev.crawfordyoung.cybond'
export const APP_REDIRECT_URI = `${APP_REDIRECT_SCHEME}:/oauth/callback`

/** Neither a DCR id (`dcr_…`) nor a CIMD one (an https URL), so none can be registered as it. */
export const APP_CLIENT_ID = 'cybond-phone-app'

/** Answered from here, never from its `oauth_clients` row (which only holds the foreign key). */
export const APP_CLIENT: OAuthClient = Object.freeze({
  id: APP_CLIENT_ID,
  kind: 'dcr',
  clientName: 'Cybond phone app',
  redirectUris: Object.freeze([APP_REDIRECT_URI]),
  clientUri: null,
  metadataExpiresAt: null,
} as const)
