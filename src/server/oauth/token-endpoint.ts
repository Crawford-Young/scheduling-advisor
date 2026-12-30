import { clientIp } from '@/lib/client-ip'
import type { RateLimitOutcome } from '@/lib/rate-limit-guard'
import { scopeString } from './config'
import { namesResourceOf, resourceOf, scopesAskedBy } from './first-party-clients'
import { NO_STORE_HEADERS, limitResponse, oauthError, readForm } from './http'
import { tokenMintLimit, tokenRefreshLimit } from './limits'
import { exchangeCode, refreshTokens, type TokenResult } from './tokens'
import { reportRedacted } from './report'

// POST /api/oauth/token (design §2.4, docs/agents/mcp-oauth.md). Form-encoded
// only, at most 8 KiB, nothing in the query string. Every answer is
// `no-store`. The token service (tokens.ts) does the one-statement work; this
// module checks the request's shape, limits it and maps the outcome to RFC
// 6749 §5. Minting fails closed: a limiter outage or a store failure issues
// nothing.

const HTTP_SERVER_ERROR = 500
const PLAN_INACTIVE_DESCRIPTION = 'Cybond plan not active'

type Params = ReadonlyMap<string, string>

function answer(result: TokenResult): Response {
  if (result.ok) {
    const { tokens } = result
    return Response.json(
      {
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        scope: scopeString(tokens.scopes),
      },
      { headers: NO_STORE_HEADERS },
    )
  }
  return result.error === 'plan_inactive'
    ? oauthError('invalid_grant', undefined, PLAN_INACTIVE_DESCRIPTION)
    : oauthError(result.error)
}

/**
 * The request's resource: null when absent, undefined when it names anything
 * but the client's own (first-party-clients.ts). `clientId` is unproven here:
 * tokens.ts holds it to the code's or token's client, resource and scopes.
 */
function requestedResource(params: Params, clientId: string): string | null | undefined {
  const raw = params.get('resource')
  if (raw === undefined) return null
  return namesResourceOf(clientId, raw) ? resourceOf(clientId) : undefined
}

function codeGrant(
  params: Params,
  clientId: string,
  resource: string | null,
): Promise<Response> | Response {
  const code = params.get('code')
  const codeVerifier = params.get('code_verifier')
  const redirectUri = params.get('redirect_uri')
  if (code === undefined || codeVerifier === undefined || redirectUri === undefined) {
    return oauthError('invalid_request')
  }
  return exchangeCode({ code, codeVerifier, clientId, redirectUri, resource }).then(answer)
}

function refreshGrant(
  params: Params,
  clientId: string,
  resource: string | null,
): Promise<Response> | Response {
  const refreshToken = params.get('refresh_token')
  if (refreshToken === undefined) return oauthError('invalid_request')
  const scope = params.get('scope')
  const scopes = scope === undefined ? null : scopesAskedBy(clientId, scope)
  if (scopes === null && scope !== undefined) return oauthError('invalid_scope')
  return refreshTokens({ refreshToken, clientId, scopes, resource }).then(answer)
}

function grant(params: Params): Promise<Response> | Response {
  const grantType = params.get('grant_type')
  if (grantType === undefined) return oauthError('invalid_request')
  if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
    return oauthError('unsupported_grant_type')
  }
  const clientId = params.get('client_id')
  if (clientId === undefined) return oauthError('invalid_request')
  const resource = requestedResource(params, clientId)
  if (resource === undefined) return oauthError('invalid_target')
  return grantType === 'authorization_code'
    ? codeGrant(params, clientId, resource)
    : refreshGrant(params, clientId, resource)
}

/**
 * Refresh spends its own, larger per-IP allowance (a hosted client refreshes
 * all its users from one egress IP); every other request, malformed or of an
 * unknown grant type included, spends the tight code-exchange bucket. Both
 * fail closed.
 */
function limitFor(params: Params, ip: string): Promise<RateLimitOutcome> {
  return params.get('grant_type') === 'refresh_token' ? tokenRefreshLimit(ip) : tokenMintLimit(ip)
}

export async function handleToken(req: Request): Promise<Response> {
  const params = await readForm(req)
  if (params instanceof Response) return params
  const limit = await limitFor(params, clientIp(req))
  if (limit !== 'ok') return limitResponse(limit)
  try {
    return await grant(params)
  } catch (error) {
    reportRedacted(error, 'token')
    return oauthError('server_error', HTTP_SERVER_ERROR)
  }
}
