import { after } from 'next/server'
import { clientIp } from '@/lib/client-ip'
import { isActivePlan } from '@/lib/plan'
import { blockedSitesSchema, type BlockedSites } from '@/lib/site-blocking'
import { BLOCKER_RESOURCE, BLOCKER_SCOPE } from '@/server/oauth/config'
import { EXTENSION_CLIENT_ID } from '@/server/oauth/extension-client'
import { NO_STORE_HEADERS, hasQuery, limitResponse, oauthError } from '@/server/oauth/http'
import {
  blockerReadLimit,
  mcpBearerPeek,
  mcpBearerSpend,
  mcpIpPeek,
  mcpIpSpend,
} from '@/server/oauth/limits'
import { reportRedacted } from '@/server/oauth/report'
import { touchGrant } from '@/server/oauth/store'
import { verifyClientToken, type ClientAccess } from '@/server/oauth/tokens'
import { listSiteRules, listTimedEvents } from '@/server/site-blocking/store'
import { unblockWindows } from '@/server/site-blocking/windows'

// GET /api/site-blocking, what the browser extension reads (#841,
// docs/agents/site-blocking.md). A plain server-only module: the route file
// only delegates. The caller is the verified token's user; nothing in the
// request names one, and the only input is the Authorization header. The order
// is /api/mcp's: query string, bearer present, caller IP budget (read; a failed
// bearer spends it), bearer budget (read; a valid token over its limit spends
// it), bearer, limit, plan, read.

const WINDOW_HOURS = 24
const MS_PER_HOUR = 60 * 60 * 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_SERVER_ERROR = 500
const REPORT_SOURCE = 'Site blocking'

/** The one kind of token this endpoint takes. */
const EXTENSION_ACCESS: ClientAccess = {
  clientId: EXTENSION_CLIENT_ID,
  resource: BLOCKER_RESOURCE,
  scope: BLOCKER_SCOPE,
}

/** `Bearer <token>` and nothing after it (RFC 6750 §2.1). */
const BEARER = /^Bearer ([^\s]+)$/i

function unauthorized(challenge: string): Response {
  return new Response(null, {
    status: HTTP_UNAUTHORIZED,
    headers: { ...NO_STORE_HEADERS, 'WWW-Authenticate': challenge },
  })
}

/** The user's rules, and when the events they name are on in the next 24 hours. */
async function blockedSites(userId: string): Promise<BlockedSites> {
  const now = new Date()
  const until = new Date(now.getTime() + WINDOW_HOURS * MS_PER_HOUR)
  const rules = await listSiteRules(userId)
  const titles = rules.flatMap((rule) => rule.titles)
  const events = titles.length === 0 ? [] : await listTimedEvents(userId, now, until)
  // Strict: a field that is not in the schema cannot leave here.
  return blockedSitesSchema.parse({
    rules: rules.map(({ domain, titles: ruleTitles }) => ({ domain, titles: ruleTitles })),
    windows: unblockWindows(events, titles),
  })
}

async function answer(req: Request, bearer: string): Promise<Response> {
  // Before the token lookup, each bearer costs a database read. Both fail open.
  const ip = clientIp(req)
  const ipBudget = await mcpIpPeek(ip)
  if (ipBudget !== 'ok') return limitResponse(ipBudget)
  const bearerBudget = await mcpBearerPeek(bearer)
  if (bearerBudget !== 'ok') return limitResponse(bearerBudget)

  const token = await verifyClientToken(bearer, EXTENSION_ACCESS)
  if (token === null) {
    await mcpIpSpend(ip)
    return unauthorized('Bearer error="invalid_token"')
  }
  const limit = await blockerReadLimit(token.userId)
  if (limit !== 'ok') {
    await mcpBearerSpend(bearer)
    return limitResponse(limit)
  }
  // `last_used_at` (Settings shows it), once the answer is out.
  after(() =>
    touchGrant(token.grantId).catch((error: unknown) =>
      reportRedacted(error, 'grant stamp', REPORT_SOURCE),
    ),
  )
  if (!isActivePlan(token.plan)) {
    return Response.json(
      { error: 'plan_inactive' },
      { status: HTTP_FORBIDDEN, headers: NO_STORE_HEADERS },
    )
  }
  return Response.json(await blockedSites(token.userId), { headers: NO_STORE_HEADERS })
}

/** Serves one GET of /api/site-blocking. Every refusal is an HTTP answer, never a redirect. */
export async function handleSiteBlocking(req: Request): Promise<Response> {
  if (hasQuery(req)) {
    return oauthError('invalid_request', undefined, 'Send the access token in a header')
  }
  const authorization = req.headers.get('authorization')
  if (authorization === null) return unauthorized('Bearer')
  const bearer = BEARER.exec(authorization)?.[1]
  if (bearer === undefined) return unauthorized('Bearer error="invalid_token"')
  try {
    return await answer(req, bearer)
  } catch (error) {
    // Redacted: a store fault's message can hold the token's hash.
    reportRedacted(error, 'request', REPORT_SOURCE)
    return oauthError('server_error', HTTP_SERVER_ERROR)
  }
}
