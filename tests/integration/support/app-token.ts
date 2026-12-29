import { randomUUID } from 'node:crypto'
import { db } from '@/db'
import { oauthClients, oauthTokens } from '@/db/schema'
import { APP_CLIENT, APP_CLIENT_ID } from '@/server/oauth/app-client'
import {
  API_RESOURCE,
  APP_SCOPE,
  BLOCKER_RESOURCE,
  BLOCKER_SCOPE,
  MCP_RESOURCE,
  type OAuthScope,
} from '@/server/oauth/config'
import type { McpScope } from '@/server/mcp/actor'
import { hashSecret, mintAccessToken } from '@/server/oauth/crypto'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID } from '@/server/oauth/extension-client'
import { keepFirstPartyClient, upsertGrant } from '@/server/oauth/store'

// Access tokens written straight to the database, for the /api/v1 suites: the
// phone app's own, and every kind the API has to refuse.

const MS_PER_HOUR = 3_600_000
const MCP_CLIENT_ID = 'dcr_pg-api-other-client'

export interface NewToken {
  readonly token: string
  readonly grantId: string
}

export interface TokenKind {
  readonly clientId?: string
  readonly scopes?: readonly OAuthScope[]
  readonly resource?: string
  readonly expiresInMs?: number
}

/** Live tokens of the right person that are not the phone app's: each a 401 on every route. */
export const NOT_THE_APPS: readonly (readonly [string, TokenKind])[] = [
  ['an MCP token', { clientId: MCP_CLIENT_ID, scopes: ['cybond.read'], resource: MCP_RESOURCE }],
  [
    "the browser extension's token",
    { clientId: EXTENSION_CLIENT_ID, scopes: [BLOCKER_SCOPE], resource: BLOCKER_RESOURCE },
  ],
  ['the right client and scope for another resource', { resource: MCP_RESOURCE }],
  ['the right resource and scope from another client', { clientId: MCP_CLIENT_ID }],
  ['the right client and resource with a calendar scope', { scopes: ['cybond.read'] }],
  ['its scope and one more', { scopes: [APP_SCOPE, 'cybond.read'] }],
]

/** The client rows the tokens point at; run once after a database reset. */
export async function seedTokenClients(): Promise<void> {
  await keepFirstPartyClient(APP_CLIENT)
  await keepFirstPartyClient(EXTENSION_CLIENT)
  await db.insert(oauthClients).values({
    id: MCP_CLIENT_ID,
    kind: 'dcr',
    clientName: 'PG client',
    redirectUris: ['https://client.example.test/cb'],
  })
}

/** A token of the phone app for `userId`, or one that differs from it by `kind`. */
export async function tokenFor(userId: string, kind: TokenKind = {}): Promise<NewToken> {
  const {
    clientId = APP_CLIENT_ID,
    scopes = [APP_SCOPE],
    resource = API_RESOURCE,
    expiresInMs = MS_PER_HOUR,
  } = kind
  const grantId = await upsertGrant({
    userId,
    clientId,
    clientName: 'PG app',
    redirectHost: 'app.example.test',
    scopes,
  })
  const token = mintAccessToken()
  await db.insert(oauthTokens).values({
    id: randomUUID(),
    tokenHash: hashSecret(token),
    kind: 'access',
    grantId,
    userId,
    clientId,
    familyId: randomUUID(),
    // The column's type names the calendar scopes only; any scope is stored in it.
    scopes: scopes as readonly McpScope[],
    resource,
    expiresAt: new Date(Date.now() + expiresInMs),
    familyExpiresAt: new Date(Date.now() + MS_PER_HOUR),
  })
  return { token, grantId }
}
