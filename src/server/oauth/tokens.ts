import { randomUUID } from 'node:crypto'
import { logger } from '@/lib/logger'
import {
  ACCESS_TOKEN_PREFIX,
  hashSecret,
  mintAccessToken,
  mintCode,
  mintRefreshToken,
  pkceMatches,
} from './crypto'
import type { OAuthScope } from './config'
import { mayConnect } from './first-party-clients'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  findAccessToken,
  findCode,
  findRefreshToken,
  insertCode,
  redeemCode,
  revokeCodeFamily,
  revokeFamily,
  revokeReusedFamily,
  rotateRefreshToken,
  spendCode,
  type AccessTokenRecord,
  type NewTokenPair,
} from './store'

// The token service (cybond-specs#37, docs/agents/mcp-oauth.md): the only
// place a Cybond secret is minted, hashed or compared. A PLAIN server-only
// module, never 'use server'. It orders the store's one-statement calls; the
// guarantees that order gives are in each function's comment. Callers pass
// plaintext and get plaintext back; only hashes reach the store.

export type TokenError = 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'plan_inactive'

export interface IssuedTokens {
  readonly accessToken: string
  readonly refreshToken: string
  /** Seconds the access token lives: the response's `expires_in`. */
  readonly expiresIn: number
  readonly scopes: readonly OAuthScope[]
}

export type TokenResult =
  | { readonly ok: true; readonly tokens: IssuedTokens }
  | { readonly ok: false; readonly error: TokenError }

export interface CodeRequest {
  readonly grantId: string
  readonly clientId: string
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly resource: string
  readonly scopes: readonly OAuthScope[]
}

export interface CodeExchange {
  readonly code: string
  readonly codeVerifier: string
  readonly clientId: string
  readonly redirectUri: string
  /** The request's `resource`, normalised by the endpoint; null when absent. */
  readonly resource: string | null
}

export interface RefreshExchange {
  readonly refreshToken: string
  readonly clientId: string
  /** Parsed `scope` (`scopesAskedBy`); null when absent (keep the token's). */
  readonly scopes: readonly OAuthScope[] | null
  readonly resource: string | null
}

const INVALID_GRANT: TokenResult = { ok: false, error: 'invalid_grant' }

interface MintedPair {
  readonly accessToken: string
  readonly refreshToken: string
  readonly hashes: NewTokenPair
}

function mintPair(): MintedPair {
  const accessToken = mintAccessToken()
  const refreshToken = mintRefreshToken()
  return {
    accessToken,
    refreshToken,
    hashes: {
      accessId: randomUUID(),
      accessHash: hashSecret(accessToken),
      refreshId: randomUUID(),
      refreshHash: hashSecret(refreshToken),
    },
  }
}

function issued(pair: MintedPair, scopes: readonly OAuthScope[]): TokenResult {
  return {
    ok: true,
    tokens: {
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      scopes,
    },
  }
}

async function codeReplayed(codeHash: string, userId: string, grantId: string): Promise<void> {
  const revoked = await revokeCodeFamily(codeHash)
  logger.warn({ userId, grantId, event: 'code_replay', revoked }, 'OAuth code replay')
}

async function refreshReused(tokenHash: string): Promise<void> {
  const owner = await revokeReusedFamily(tokenHash)
  if (owner) logger.warn({ ...owner, event: 'refresh_reuse' }, 'OAuth refresh token reuse')
}

/** Stores a fresh code (its hash only) under a new token family and answers the code. */
export async function issueAuthorizationCode(request: CodeRequest): Promise<string> {
  const code = mintCode()
  await insertCode({ ...request, codeHash: hashSecret(code), familyId: randomUUID() })
  return code
}

/**
 * `grant_type=authorization_code`. One read (code, grant state, plan), then
 * ONE write: a failed check still spends the code (a wrong verifier cannot be
 * retried), and a passing one spends it and issues the pair in the same
 * statement. Whenever the code turns out already used (a replay, expired or
 * not, or a lost race with a concurrent redeem) the family minted from it is
 * revoked.
 */
export async function exchangeCode(input: CodeExchange): Promise<TokenResult> {
  const codeHash = hashSecret(input.code)
  const code = await findCode(codeHash)
  if (!code) return INVALID_GRANT
  // Spent before expired: a replay of a spent code revokes its family even
  // after the code's minute is up.
  if (code.used) {
    await codeReplayed(codeHash, code.userId, code.grantId)
    return INVALID_GRANT
  }
  if (code.expired) return INVALID_GRANT
  const matches =
    code.clientId === input.clientId &&
    code.redirectUri === input.redirectUri &&
    (input.resource === null || input.resource === code.resource) &&
    pkceMatches(input.codeVerifier, code.codeChallenge)
  const error: TokenError | null =
    !matches || !code.grantLive
      ? 'invalid_grant'
      : mayConnect(code.clientId, code.plan)
        ? null
        : 'plan_inactive'
  if (error) {
    if (!(await spendCode(codeHash))) await codeReplayed(codeHash, code.userId, code.grantId)
    return { ok: false, error }
  }
  const pair = mintPair()
  const outcome = await redeemCode(codeHash, pair.hashes)
  if (outcome.issued) return issued(pair, code.scopes)
  if (!outcome.spent) await codeReplayed(codeHash, code.userId, code.grantId)
  return INVALID_GRANT
}

/**
 * `grant_type=refresh_token`. The read comes first, so a wrong client, a dead
 * grant, a lapsed plan or a widened scope never spends the token. Then ONE
 * statement rotates it and issues the new pair. A rotated token presented
 * again (a reuse, or the loser of two refreshes racing; no grace window)
 * revokes the whole family, checked before the client so any presenter
 * triggers it.
 */
export async function refreshTokens(input: RefreshExchange): Promise<TokenResult> {
  const tokenHash = hashSecret(input.refreshToken)
  const token = await findRefreshToken(tokenHash)
  if (!token) return INVALID_GRANT
  // Reuse first: a rotated token revokes its family whoever presents it.
  if (token.revokedReason === 'rotated') {
    await refreshReused(tokenHash)
    return INVALID_GRANT
  }
  if (token.clientId !== input.clientId) return INVALID_GRANT
  if (!token.live || !token.grantLive) return INVALID_GRANT
  if (!mayConnect(token.clientId, token.plan)) return { ok: false, error: 'plan_inactive' }
  if (input.resource !== null && input.resource !== token.resource) {
    return { ok: false, error: 'invalid_target' }
  }
  const scopes = input.scopes ?? token.scopes
  if (!scopes.every((scope) => token.scopes.includes(scope))) {
    return { ok: false, error: 'invalid_scope' }
  }
  const pair = mintPair()
  if (
    await rotateRefreshToken({ tokenHash, clientId: input.clientId, scopes, pair: pair.hashes })
  ) {
    return issued(pair, scopes)
  }
  await refreshReused(tokenHash)
  return INVALID_GRANT
}

/** RFC 7009: revokes the token's whole family. Silent for an unknown token (no oracle). */
export async function revokeToken(token: string, clientId: string): Promise<void> {
  await revokeFamily(hashSecret(token), clientId)
}

/**
 * The bearer check of `/api/mcp`, and the first half of `verifyClientToken`: a
 * live `cyb_at_` access token for this resource under a live grant, with the
 * user's plan.
 * Anything else (a refresh token, an Auth.js session token, garbage) is null
 * without a query.
 */
export async function verifyAccessToken(
  token: string,
  resource: string,
): Promise<AccessTokenRecord | null> {
  if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null
  return findAccessToken(hashSecret(token), resource)
}

/** What a first-party client's token must be: of this client, for this resource, with this scope. */
export interface ClientAccess {
  readonly clientId: string
  readonly resource: string
  readonly scope: OAuthScope
}

/**
 * The bearer check of an endpoint that serves one first-party client
 * (first-party-clients.ts): `verifyAccessToken` for its resource, then its client
 * and its one scope with no other. Null for every other token.
 */
export async function verifyClientToken(
  token: string,
  { clientId, resource, scope }: ClientAccess,
): Promise<AccessTokenRecord | null> {
  const record = await verifyAccessToken(token, resource)
  if (record === null || record.clientId !== clientId) return null
  const [first, ...others] = record.scopes
  return first === scope && others.length === 0 ? record : null
}
