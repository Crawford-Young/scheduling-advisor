import { z } from 'zod'
import { clientIp } from '@/lib/client-ip'
import { checkedClientMetadata } from './client-metadata'
import {
  JSON_CONTENT_TYPE,
  NO_STORE_HEADERS,
  OAUTH_BODY_MAX_BYTES,
  hasContentType,
  limitResponse,
  oauthError,
  readCappedText,
} from './http'
import { registerLimit } from './limits'
import { insertDcrClient } from './store'
import { reportRedacted } from './report'

// POST /api/oauth/register: RFC 7591 dynamic client registration (design
// §2.2, docs/agents/mcp-oauth.md). Public clients only: no secret is minted,
// stored or answered, and a registration grants nothing on its own. Unused
// registrations are swept after a day (store.ts `sweep`).

const HTTP_CREATED = 201
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_SERVER_ERROR = 500
const MS_PER_SECOND = 1000

const GRANT_TYPES = ['authorization_code', 'refresh_token'] as const
const RESPONSE_TYPES = ['code'] as const
const AUTH_METHOD = 'none'

/**
 * The RFC 7591 §2 fields a public client may send. The display fields this
 * server never shows (logo, terms, policy, contacts, software) are accepted
 * and dropped; anything else, `jwks`/`jwks_uri` or a secret auth method
 * included, is refused.
 */
const registrationSchema = z.strictObject({
  redirect_uris: z.array(z.string()),
  client_name: z.string().optional(),
  client_uri: z.string().optional(),
  token_endpoint_auth_method: z.literal(AUTH_METHOD).optional(),
  grant_types: z.array(z.enum(GRANT_TYPES)).optional(),
  response_types: z.array(z.enum(RESPONSE_TYPES)).optional(),
  scope: z.string().optional(),
  logo_uri: z.string().optional(),
  tos_uri: z.string().optional(),
  policy_uri: z.string().optional(),
  contacts: z.array(z.string()).optional(),
  software_id: z.string().optional(),
  software_version: z.string().optional(),
})

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function handleRegister(req: Request): Promise<Response> {
  if (!hasContentType(req, JSON_CONTENT_TYPE)) {
    return oauthError('invalid_client_metadata', undefined, 'Expected application/json')
  }
  const limit = await registerLimit(clientIp(req))
  if (limit !== 'ok') return limitResponse(limit)
  const text = await readCappedText(req, OAUTH_BODY_MAX_BYTES)
  if (text === null) return oauthError('invalid_request', HTTP_PAYLOAD_TOO_LARGE)

  const parsed = registrationSchema.safeParse(parseJson(text))
  if (!parsed.success) {
    const aboutUris = parsed.error.issues.some((issue) => issue.path[0] === 'redirect_uris')
    return oauthError(aboutUris ? 'invalid_redirect_uri' : 'invalid_client_metadata')
  }
  const checked = checkedClientMetadata(parsed.data)
  if (!checked.ok) return oauthError(checked.error)

  try {
    const client = await insertDcrClient(checked.metadata)
    return Response.json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.now() / MS_PER_SECOND),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        ...(client.clientUri !== null && { client_uri: client.clientUri }),
        grant_types: GRANT_TYPES,
        response_types: RESPONSE_TYPES,
        token_endpoint_auth_method: AUTH_METHOD,
      },
      { status: HTTP_CREATED, headers: NO_STORE_HEADERS },
    )
  } catch (error) {
    reportRedacted(error, 'register')
    return oauthError('server_error', HTTP_SERVER_ERROR)
  }
}
