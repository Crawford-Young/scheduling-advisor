import { env } from '@/env'

// Outlook connect and import (cybond-specs#62): where Microsoft's endpoints are
// and whether the feature is on. A PLAIN server-only module. The e2e dev server
// points both hosts at a fake Microsoft on loopback through
// `E2E_MICROSOFT_API_ROOT`, under the rules of `google-api-root.ts`: read from
// the process env, ignored in production, and only a loopback http root taken.

/**
 * Whether Outlook is offered at all. Off until the points
 * `docs/agents/outlook-import.md` lists as unconfirmed are checked against real
 * accounts. The one switch: `outlookCredentials` is null while it is off, and
 * nothing connects, refreshes or shows a row without them.
 */
export const OUTLOOK_CONNECT: boolean = false

const LOGIN_ROOT = 'https://login.microsoftonline.com/'
const GRAPH_ROOT = 'https://graph.microsoft.com/'
/** Work, school and personal accounts. */
const OAUTH_PATH = 'common/oauth2/v2.0/'
const GRAPH_PATH = 'v1.0/'
const CALLBACK_PATH = '/api/connect/outlook/callback'

/** Read calendars, nothing else; `offline_access` is what grants a refresh token. */
export const CALENDAR_SCOPE = 'https://graph.microsoft.com/Calendars.Read'
export const OUTLOOK_SCOPES: readonly string[] = [
  'openid',
  'email',
  'offline_access',
  CALENDAR_SCOPE,
]

/** `http://127.0.0.1:<port>/`, nothing else. */
const LOOPBACK_ROOT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/

export interface OutlookCredentials {
  readonly clientId: string
  readonly clientSecret: string
}

/**
 * The app's registration with Microsoft, or null while the feature is off:
 * `OUTLOOK_CONNECT` is off (the e2e fake Microsoft turns it on), or it is unset.
 */
export function outlookCredentials(): OutlookCredentials | null {
  if (!OUTLOOK_CONNECT && rootOverride() === null) return null
  const { OUTLOOK_CLIENT_ID: clientId, OUTLOOK_CLIENT_SECRET: clientSecret } = env
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

function rootOverride(): string | null {
  const value = process.env.E2E_MICROSOFT_API_ROOT
  if (process.env.NODE_ENV === 'production' || !value || !LOOPBACK_ROOT.test(value)) return null
  return value
}

export function outlookAuthorizeUrl(): string {
  return `${rootOverride() ?? LOGIN_ROOT}${OAUTH_PATH}authorize`
}

export function outlookTokenUrl(): string {
  return `${rootOverride() ?? LOGIN_ROOT}${OAUTH_PATH}token`
}

/** Graph's versioned root, with a trailing slash. */
export function graphRoot(): string {
  return `${rootOverride() ?? GRAPH_ROOT}${GRAPH_PATH}`
}

/** Registered with Microsoft, and sent on both legs: the two must match exactly. */
export function outlookRedirectUri(): string {
  return new URL(CALLBACK_PATH, env.NEXT_PUBLIC_APP_URL).href
}
