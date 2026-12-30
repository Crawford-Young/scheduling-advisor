import { isActivePlan, type UserPlan } from '@/lib/plan'
import { APP_CLIENT, APP_CLIENT_ID, APP_REDIRECT_SCHEME } from './app-client'
import {
  API_RESOURCE,
  APP_SCOPE,
  BLOCKER_RESOURCE,
  BLOCKER_SCOPE,
  MCP_RESOURCE,
  isMcpResource,
  normaliseResource,
  parseScopeParam,
  type FirstPartyScope,
  type OAuthScope,
} from './config'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID, EXTENSION_HOST } from './extension-client'
import { isRegisteredRedirect } from './redirect-uri'
import type { OAuthClient } from './store'
import type { ClientAccess } from './tokens'

// The clients this server knows without a registration: Cybond's own, one row
// each (docs/agents/mcp-oauth.md). A plain server-only module. WHICH CLIENT
// ASKS decides the world it gets: a client in this table gets its one scope on
// its one resource and nothing else; every other client gets the calendar
// scopes on /api/mcp and nothing else. No request can name both, and tokens.ts
// holds a refresh to its token's client, resource and scopes.

interface FirstPartyAccess extends ClientAccess {
  readonly scope: FirstPartyScope
}

interface FirstParty {
  readonly client: OAuthClient
  /** The only tokens it is ever given, and the only ones its endpoint takes. */
  readonly access: FirstPartyAccess
  /** Whether connecting, and staying connected, takes a Cybond plan. */
  readonly needsPlan: boolean
  /** Whether a redirect is on this client's own ground, however it is written. */
  readonly owns: (redirect: URL) => boolean
}

const TRAILING_DOTS = /\.+$/

const EXTENSION: FirstParty = {
  client: EXTENSION_CLIENT,
  access: { clientId: EXTENSION_CLIENT_ID, resource: BLOCKER_RESOURCE, scope: BLOCKER_SCOPE },
  needsPlan: true,
  owns: ({ hostname }) => hostname.replace(TRAILING_DOTS, '') === EXTENSION_HOST,
}

const PHONE_APP: FirstParty = {
  client: APP_CLIENT,
  access: { clientId: APP_CLIENT_ID, resource: API_RESOURCE, scope: APP_SCOPE },
  // The app shows what the website shows, and the website asks for no plan.
  needsPlan: false,
  owns: ({ protocol }) => protocol === `${APP_REDIRECT_SCHEME}:`,
}

/** The one kind of token `/api/site-blocking` takes. */
export const EXTENSION_ACCESS: ClientAccess = EXTENSION.access

/** The one kind of token `/api/v1` takes. */
export const APP_ACCESS: ClientAccess = PHONE_APP.access

const FIRST_PARTIES: readonly FirstParty[] = [EXTENSION, PHONE_APP]

function firstPartyOf(clientId: string): FirstParty | undefined {
  return FIRST_PARTIES.find(({ client }) => client.id === clientId)
}

/** The client this server knows without a registration, or null for any other id. */
export function firstPartyClient(clientId: string): OAuthClient | null {
  return firstPartyOf(clientId)?.client ?? null
}

/** Whether a redirect is on the ground of one of Cybond's own clients: no other client's. */
export function isReservedRedirect(uri: string): boolean {
  if (!URL.canParse(uri)) return false
  const url = new URL(uri)
  return FIRST_PARTIES.some(({ owns }) => owns(url))
}

/**
 * Whether `client` may be sent back to `uri`. One of Cybond's own: to the
 * redirect in its row, exactly. Any other: to one on its registered list
 * exactly, and never on reserved ground (a row stored with one is refused here
 * too).
 */
export function isClientRedirect(client: OAuthClient, uri: string): boolean {
  const own = firstPartyClient(client.id)
  if (own !== null) return own.redirectUris.includes(uri)
  return !isReservedRedirect(uri) && isRegisteredRedirect(client.redirectUris, uri)
}

/**
 * The scopes a client's `scope` parameter asks for, or null (`invalid_scope`).
 * One of Cybond's own must ask for exactly its one scope; every other client
 * goes through `parseScopeParam`, which knows none of those.
 */
export function scopesAskedBy(clientId: string, value: string | null): OAuthScope[] | null {
  const own = firstPartyOf(clientId)
  if (own === undefined) return parseScopeParam(value)
  return value?.trim() === own.access.scope ? [own.access.scope] : null
}

/** The one resource a client's tokens are for. */
export function resourceOf(clientId: string): string {
  return firstPartyOf(clientId)?.access.resource ?? MCP_RESOURCE
}

/** Whether a `resource` parameter names the client's own resource, as normalised. */
export function namesResourceOf(clientId: string, raw: string): boolean {
  const own = firstPartyOf(clientId)
  return own === undefined ? isMcpResource(raw) : normaliseResource(raw) === own.access.resource
}

/**
 * Whether a person on `plan` may connect `clientId` and keep it connected: the
 * one plan check of the consent page, its action, the code exchange and the
 * refresh. Every client needs a plan but the ones whose row says otherwise.
 */
export function mayConnect(clientId: string, plan: UserPlan): boolean {
  return firstPartyOf(clientId)?.needsPlan === false || isActivePlan(plan)
}
