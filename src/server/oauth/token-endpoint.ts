import { clientIp } from '@/lib/client-ip'
import { reportError } from '@/lib/report-error'
import { MCP_RESOURCE, parseScopeParam, scopeString } from './config'
import { NO_STORE_HEADERS, limitResponse, oauthError, readForm } from './http'
import { tokenMintLimit } from './limits'
import { exchangeCode, refreshTokens, type TokenResult } from './tokens'

// POST /api/oauth/token (design §2.4, docs/agents/mcp-oauth.md). Form-encoded
// only, at most 8 KiB, nothing in the query string. Every answer is
// `no-store`. The token service (tokens.ts) does the one-statement work; this
// module checks the request's shape, limits it and maps the outcome to RFC
// 6749 §5. Minting fails closed: a limiter outage or a store failure issues
// nothing.

const HTTP_SERVER_ERROR = 500
const PLAN_INACTIVE_DESCRIPTION = 'Cybond plan not active'

type Params = ReadonlyMap<string, string>

/**
 * A `resource` as compared: scheme and host lowercased and a default port
 * dropped (the URL parser's own normalisation); the path is kept as sent.
 * Null for a value that is not an absolute URL or carries a fragment (RFC
 * 8707 §2).
 */
export function normaliseResource(raw: string): string | null {
  if (raw.includes('#')) return null
  try {
    return new URL(raw).href
  } catch {
    return null
  }
}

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

/** The request's resource: null when absent, undefined when it names anything but /api/mcp. */
function requestedResource(params: Params): string | null | undefined {
  const raw = params.get('resource')
  if (raw === undefined) return null
  return normaliseResource(raw) === MCP_RESOURCE ? MCP_RESOURCE : undefined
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
  const scopes = scope === undefined ? null : parseScopeParam(scope)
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
  const resource = requestedResource(params)
  if (resource === undefined) return oauthError('invalid_target')
  return grantType === 'authorization_code'
    ? codeGrant(params, clientId, resource)
    : refreshGrant(params, clientId, resource)
}

export async function handleToken(req: Request): Promise<Response> {
  const params = await readForm(req)
  if (params instanceof Response) return params
  const limit = await tokenMintLimit(clientIp(req), params.get('client_id') ?? null)
  if (limit !== 'ok') return limitResponse(limit)
  try {
    return await grant(params)
  } catch (error) {
    reportError(error)
    return oauthError('server_error', HTTP_SERVER_ERROR)
  }
}
