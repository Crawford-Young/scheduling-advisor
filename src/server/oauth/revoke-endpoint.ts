import { clientIp } from '@/lib/client-ip'
import { NO_STORE_HEADERS, limitResponse, oauthError, readForm } from './http'
import { revokeLimit } from './limits'
import { revokeToken } from './tokens'
import { reportRedacted } from './report'

// POST /api/oauth/revoke: RFC 7009 (design §2.5, docs/agents/mcp-oauth.md).
// One statement revokes the whole family of whichever token was sent. The
// answer is 200 whether or not the token was known, so it is no oracle;
// `token_type_hint` is ignored (both kinds are looked up by the same hash).
// It never revokes the grant: the user does that in Settings.

const HTTP_SERVICE_UNAVAILABLE = 503

export async function handleRevoke(req: Request): Promise<Response> {
  const params = await readForm(req)
  if (params instanceof Response) return params
  const limit = await revokeLimit(clientIp(req))
  if (limit !== 'ok') return limitResponse(limit)
  const token = params.get('token')
  const clientId = params.get('client_id')
  if (token === undefined || clientId === undefined) return oauthError('invalid_request')
  try {
    await revokeToken(token, clientId)
  } catch (error) {
    reportRedacted(error, 'revoke')
    return oauthError('temporarily_unavailable', HTTP_SERVICE_UNAVAILABLE)
  }
  return new Response(null, { status: 200, headers: NO_STORE_HEADERS })
}
