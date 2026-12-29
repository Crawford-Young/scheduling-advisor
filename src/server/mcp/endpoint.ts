import {
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  originValidationResponse,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server'
import { after } from 'next/server'
import { clientIp } from '@/lib/client-ip'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { isActivePlan } from '@/lib/plan'
import { MCP_RESOURCE, isMcpScope } from '@/server/oauth/config'
import { readCappedText } from '@/server/oauth/http'
import {
  mcpBearerPeek,
  mcpBearerSpend,
  mcpIpPeek,
  mcpIpSpend,
  mcpReadLimit,
  mcpTokenLimit,
  mcpWriteLimit,
} from '@/server/oauth/limits'
import { reportRedacted } from '@/server/oauth/report'
import {
  finishAuditRow,
  reserveAuditRow,
  touchGrant,
  type AccessTokenRecord,
} from '@/server/oauth/store'
import { verifyAccessToken } from '@/server/oauth/tokens'
import type { McpActorClaims } from '@/server/mcp/actor'
import { createMcpServer, type ReadHooks, type WriteHooks } from '@/server/mcp/server'

// POST /api/mcp, the bearer-token resource server (cybond-specs#37, design
// §2.6, docs/agents/mcp-oauth.md "The /api/mcp route"). A plain server-only
// module: the route file only delegates. The order is fixed: Origin, declared
// size, query token, bearer present, caller IP budget (read; a failed bearer
// spends it), bearer budget (read; a valid token the limits refuse spends it),
// bearer, claims, limits, body, serve. The claims come from the verified token row and from nothing the
// caller sends; `createMcpServer` makes the actor from them (`checkedActor`),
// so no actor is made here.

/** The body cap, declared and actual (design §2.6 step 2). */
export const MCP_BODY_MAX_BYTES = 64 * 1024

const RESOURCE_URL = new URL(MCP_RESOURCE)
const RESOURCE_METADATA_URL = getOAuthProtectedResourceMetadataUrl(RESOURCE_URL)
/** No browser origin is allowed: MCP clients are not browsers (design §10). */
const NO_BROWSER_ORIGINS: string[] = []
const REDACTED_TOKEN = '<redacted>'
const MS_PER_SECOND = 1000
const RETRY_AFTER_SECONDS = 60
const FALLBACK_TIME_ZONE = 'UTC'
/** A named IANA zone starts with a letter; a raw offset (`+02:00`) never does. */
const ZONE_NAME_START = /^[A-Za-z]/

const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500

// JSON-RPC 2.0 error codes; -32000 to -32099 are the server's own.
const RPC_PARSE_ERROR = -32700
const RPC_INVALID_REQUEST = -32600
const RPC_INTERNAL_ERROR = -32603
const RPC_RATE_LIMITED = -32000

/** The fixed audit vocabulary: never caller text. */
const AUDIT_ACTIONS: ReadonlyMap<string, string> = new Map([
  ['create_event', 'create'],
  ['update_event', 'update'],
  ['delete_event', 'delete'],
  ['log_check_in', 'check_in'],
  ['rate_day', 'rate'],
])
const UNKNOWN_AUDIT_ACTION = 'other'

/** The audit row's `action` for a write tool, from a fixed list. */
export function auditAction(toolName: string): string {
  return AUDIT_ACTIONS.get(toolName) ?? UNKNOWN_AUDIT_ACTION
}

function rpcError(
  status: number,
  code: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return Response.json(
    { jsonrpc: '2.0', error: { code, message }, id: null },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  )
}

function tooLarge(): Response {
  return rpcError(HTTP_PAYLOAD_TOO_LARGE, RPC_INVALID_REQUEST, 'Request body too large')
}

/** RFC 6750 §3 with RFC 9728 §5.1: no credentials, so no error code, only discovery. */
function discoveryChallenge(): Response {
  return new Response(null, {
    status: HTTP_UNAUTHORIZED,
    headers: {
      'Cache-Control': 'no-store',
      'WWW-Authenticate': `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`,
    },
  })
}

/**
 * The SDK's bearer check over our verifier: a live `cyb_at_` token for this
 * resource. The SDK compares `resource` with the expected one and refuses a
 * token with no `expiresAt`, so both are filled. The token itself never
 * leaves here: `AuthInfo.token` is a placeholder.
 */
async function authenticate(
  authorization: string,
  ip: string,
): Promise<{ readonly record: AccessTokenRecord; readonly authInfo: AuthInfo } | Response> {
  const verified: { record?: AccessTokenRecord } = {}
  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token) {
      const record = await verifyAccessToken(token, MCP_RESOURCE)
      // The resource already keeps the tokens of Cybond's own clients out; so do their scopes.
      if (record === null || !record.scopes.every(isMcpScope)) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid access token')
      }
      verified.record = record
      return {
        token: REDACTED_TOKEN,
        clientId: record.clientId,
        scopes: [...record.scopes],
        expiresAt: Math.floor(record.expiresAt.getTime() / MS_PER_SECOND),
        resource: RESOURCE_URL,
      }
    },
  }
  try {
    const authInfo = await verifyBearerToken(authorization, {
      verifier,
      expectedResource: RESOURCE_URL,
      resourceMetadataUrl: RESOURCE_METADATA_URL,
    })
    return { record: verified.record!, authInfo }
  } catch (error) {
    // A failed bearer spends the caller IP's budget; a valid one never does,
    // even when its limits refuse it, so users sharing a client's egress IP
    // cannot lock each other out. A store fault is not a bad token: report it (redacted:
    // the query holds the token hash) before the SDK's generic 500.
    if (error instanceof OAuthError) await mcpIpSpend(ip)
    else reportRedacted(error, 'bearer check', 'MCP')
    return bearerAuthChallengeResponse(error, { resourceMetadataUrl: RESOURCE_METADATA_URL })
  }
}

/**
 * User, then token (design §9). No per-client bucket (#342): client ids are
 * public, so other accounts could fill one and lock that client's users out,
 * and the per-user limit already bounds every user and client pair. A request
 * the user limit refuses never spends the token's. Both fail open on an outage.
 */
async function limited(record: AccessTokenRecord): Promise<boolean> {
  return (
    (await mcpReadLimit(record.userId)) !== 'ok' || (await mcpTokenLimit(record.tokenId)) !== 'ok'
  )
}

function rateLimited(): Response {
  return rpcError(HTTP_TOO_MANY_REQUESTS, RPC_RATE_LIMITED, 'Rate limit exceeded', {
    'Retry-After': String(RETRY_AFTER_SECONDS),
  })
}

/**
 * The write pair for ONE request (a batch is refused, so one tool call): the
 * per-user write limit (fails closed), then the audit row opened before the
 * write; a throw from either refuses the write in `server.ts`. Both act for
 * the token's claims, the same ones the server was built from.
 */
function writeHooks(claims: McpActorClaims): WriteHooks {
  let auditId = ''
  return {
    async beforeWrite(_caller, tool) {
      if ((await mcpWriteLimit(claims.userId)) !== 'ok') return 'refuse'
      auditId = await reserveAuditRow({
        userId: claims.userId,
        grantId: claims.grantId,
        clientName: claims.clientName,
        tool: tool.name,
        action: auditAction(tool.name),
      })
      return 'allow'
    },
    async afterWrite(_caller, _tool, outcome, targetId) {
      await finishAuditRow({ id: auditId, userId: claims.userId, outcome, targetId })
    },
  }
}

/** What the route hands `handleMcp`: the work this module never loads itself. */
export interface McpEndpointOptions {
  /**
   * Run after a read that lists the schedule answered (#412): the route passes
   * the Google import's on-read sync. It is handed the token's user and no one
   * else; a throw never fails the read (`server.ts`).
   */
  readonly onScheduleRead?: (userId: string) => void
}

/**
 * The read hook for ONE request: `onScheduleRead` for the token's claims, the
 * same ones the server was built from, never anything a tool was sent. None
 * when the route passed nothing.
 */
function readHooks(
  claims: McpActorClaims,
  onScheduleRead: McpEndpointOptions['onScheduleRead'],
): ReadHooks | undefined {
  if (onScheduleRead === undefined) return undefined
  return {
    async afterRead() {
      onScheduleRead(claims.userId)
    },
  }
}

/** The body as parsed JSON, or the refusal: too large, not JSON, or a batch. */
async function parsedBody(req: Request): Promise<{ readonly body: unknown } | Response> {
  const text = await readCappedText(req, MCP_BODY_MAX_BYTES)
  if (text === null) return tooLarge()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return rpcError(HTTP_BAD_REQUEST, RPC_PARSE_ERROR, 'Parse error')
  }
  // A batch would pass the per-request limit and the one-call hooks as one call.
  if (Array.isArray(body)) {
    return rpcError(HTTP_BAD_REQUEST, RPC_INVALID_REQUEST, 'Batch requests are not supported')
  }
  return { body }
}

/** Serves one POST to /api/mcp. Never redirects; every refusal is an HTTP answer. */
export async function handleMcp(req: Request, options: McpEndpointOptions = {}): Promise<Response> {
  const refusedOrigin = originValidationResponse(req, NO_BROWSER_ORIGINS)
  if (refusedOrigin) return refusedOrigin
  if (Number(req.headers.get('content-length')) > MCP_BODY_MAX_BYTES) return tooLarge()
  if (new URL(req.url).searchParams.has('access_token')) {
    return rpcError(HTTP_BAD_REQUEST, RPC_INVALID_REQUEST, 'Send the access token in a header')
  }

  const authorization = req.headers.get('authorization')
  if (authorization === null) return discoveryChallenge()
  // Before the token lookup, each bearer costs a database read: a spent IP
  // budget refuses without one. Read only; fails open.
  const ip = clientIp(req)
  if ((await mcpIpPeek(ip)) !== 'ok') return rateLimited()
  // The bearer as the SDK splits it from the header, so a token that verifies
  // is this string; its spent budget refuses without a lookup. Fails open.
  const bearer = authorization.split(' ')[1] ?? ''
  if ((await mcpBearerPeek(bearer)) !== 'ok') return rateLimited()
  const authenticated = await authenticate(authorization, ip)
  if (authenticated instanceof Response) return authenticated
  const { record, authInfo } = authenticated

  // A valid token over its own limits spends its own pre-lookup budget, never
  // its IP's, so its flood is refused at the bearer peek, before any lookup,
  // and other users behind the same IP are untouched. Fails open.
  if (await limited(record)) {
    await mcpBearerSpend(bearer)
    return rateLimited()
  }

  // `last_used_at`, once the answer is out; it never fails the request. Only
  // for a request the limits let through: a refusal queues no UPDATE.
  after(() =>
    touchGrant(record.grantId).catch((error: unknown) =>
      reportRedacted(error, 'grant stamp', 'MCP'),
    ),
  )

  const parsed = await parsedBody(req)
  if (parsed instanceof Response) return parsed

  const claims: McpActorClaims = {
    userId: record.userId,
    grantId: record.grantId,
    clientName: record.clientName,
    scopes: record.scopes.filter(isMcpScope),
    timeZone: ZONE_NAME_START.test(record.timeZone) ? record.timeZone : FALLBACK_TIME_ZONE,
    planActive: isActivePlan(record.plan),
  }
  let server: ReturnType<typeof createMcpServer>
  try {
    // One server per request; `checkedActor` inside refuses claims that are not an actor.
    server = createMcpServer(claims, {
      writeHooks: writeHooks(claims),
      readHooks: readHooks(claims, options.onScheduleRead),
    })
  } catch (error) {
    logger.error({ errorName: errorName(error) }, 'MCP server not built')
    return rpcError(HTTP_SERVER_ERROR, RPC_INTERNAL_ERROR, 'Internal error')
  }
  const handler = createMcpHandler(() => server, {
    legacy: 'stateless',
    maxRequestBodySize: MCP_BODY_MAX_BYTES,
    // Redacted: a handler error can quote caller headers or a store query.
    onerror: (error) => reportRedacted(error, 'request', 'MCP'),
  })
  return handler.fetch(req, { authInfo, parsedBody: parsed.body })
}
