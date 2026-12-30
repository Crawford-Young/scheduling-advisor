import { SITE_URL } from '@/lib/site-routes'
import { ORIGIN } from './origin'

// The extension's half of its OAuth client. The server's half is
// src/server/oauth/{config,extension-client}.ts, which the extension cannot
// import (node:crypto); config.test.ts holds the two together.

export const CLIENT_ID = 'cybond-site-blocker'
export const SCOPE = 'blocker:read'
/** What `chrome.identity.getRedirectURL` is given: the path of the registered redirect. */
export const REDIRECT_PATH = 'cybond'
/** Names of the live app, whichever origin answers. */
export const ISSUER = SITE_URL
export const RESOURCE = `${SITE_URL}/api/site-blocking`

export const LIST_URL = `${ORIGIN}/api/site-blocking`
export const AUTHORIZE_URL = `${ORIGIN}/oauth/authorize`
export const TOKEN_URL = `${ORIGIN}/api/oauth/token`
export const REVOKE_URL = `${ORIGIN}/api/oauth/revoke`
export const SETTINGS_URL = `${ORIGIN}/settings#site-blocking`
export const CONNECTIONS_URL = `${ORIGIN}/settings#connected-apps`
/** The host permission the manifest asks for. */
export const CYBOND_ACCESS = `${ORIGIN}/*`

export const MINUTE_MS = 60_000
export const CHECK_EVERY_MINUTES = 5
const PAUSE_MINUTES = 15
export const PAUSE_MS = PAUSE_MINUTES * MINUTE_MS
/** A token this close to its end is refreshed before it is used. */
export const TOKEN_MARGIN_MS = MINUTE_MS
const REQUEST_TIMEOUT_SECONDS = 20
export const REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_SECONDS * 1000
