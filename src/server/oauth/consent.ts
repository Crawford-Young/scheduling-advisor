import { displayClientName } from '@/lib/oauth-client-name'
import type { McpScope } from '@/server/mcp/actor'
import { openConsent, type ConsentTicket } from './consent-cookie'
import {
  isAllowedRedirectUri,
  isLoopbackRedirect,
  isRegisteredRedirect,
  redirectHostOf,
} from './redirect-uri'
import { findClient, type OAuthClient } from './store'

// The consent check the page and the decide action share (cybond-specs#37,
// design note §2.3, §5, §11). A PLAIN server-only module that takes the
// caller's auth() user id. The cookie must verify, be unexpired and be bound
// to that user, and its client and exact redirect URI must still hold in the
// database. Every failure is the same answer, so nothing reveals which check
// failed.

export interface ConsentCheckInput {
  readonly cookieValue: string | undefined
  /** The auth() user: the caller reads it, never a request parameter. */
  readonly userId: string
  readonly key: Buffer
  readonly nowSeconds: number
}

export type ConsentCheck =
  | { readonly ok: true; readonly ticket: ConsentTicket; readonly client: OAuthClient }
  | { readonly ok: false }

/** What the consent screen shows: nothing from the request that was not validated. */
export interface ConsentView {
  /** Cleaned and capped (`displayClientName`): a client picks its own name. */
  readonly clientName: string
  /** Host (and port) the person is sent back to. */
  readonly redirectHost: string
  /** Every registered redirect URI is loopback: the app runs on their computer. */
  readonly runsLocally: boolean
  readonly scopes: readonly McpScope[]
  readonly planActive: boolean
  /** Echoed by the form, checked against the cookie. */
  readonly nonce: string
}

const REFUSED: ConsentCheck = { ok: false }

export async function checkConsent(input: ConsentCheckInput): Promise<ConsentCheck> {
  const ticket = openConsent(input.cookieValue, input.key, input.nowSeconds)
  if (ticket === null || ticket.userId !== input.userId) return REFUSED
  const client = await findClient(ticket.clientId)
  if (!client || !isRegisteredRedirect(client.redirectUris, ticket.redirectUri)) return REFUSED
  return { ok: true, ticket, client }
}

export function consentView(
  ticket: ConsentTicket,
  client: OAuthClient,
  planActive: boolean,
): ConsentView {
  return {
    clientName: displayClientName(client.clientName),
    redirectHost: redirectHostOf(ticket.redirectUri),
    runsLocally: client.redirectUris.every(
      (uri) => isAllowedRedirectUri(uri) && isLoopbackRedirect(uri),
    ),
    scopes: ticket.scopes,
    planActive,
    nonce: ticket.nonce,
  }
}
