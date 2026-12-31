import type { RateLimitOutcome } from '@/lib/rate-limit-guard'
import { after } from 'next/server'
import { z } from 'zod'
import {
  API_ERROR_STATUS,
  eventSchema,
  type ApiError,
  type ApiErrorCode,
  type ApiEvent,
  type ApiRoute,
} from '@/lib/api-v1/contract'
import { clientIp } from '@/lib/client-ip'
import { NOT_FOUND } from '@/lib/refusals'
import { reportError } from '@/lib/report-error'
import type { ReadResult } from '@/server/core/read-rows'
import { APP_ACCESS } from '@/server/oauth/first-party-clients'
import {
  hasContentType,
  JSON_CONTENT_TYPE,
  NO_STORE_HEADERS,
  readCappedText,
} from '@/server/oauth/http'
import {
  apiBearerPeek,
  apiBearerSpend,
  apiIpPeek,
  apiIpSpend,
  apiReadLimit,
  apiWriteLimit,
} from '@/server/oauth/limits'
import { reportRedacted } from '@/server/oauth/report'
import { touchGrant, type AccessTokenRecord } from '@/server/oauth/store'
import { verifyClientToken } from '@/server/oauth/tokens'

// What every `/api/v1` route does around its own work (cybond-specs#67,
// docs/agents/api-v1.md). A plain server-only module, never 'use server'. The
// order is fixed: bearer present, caller IP budget (read; a failed bearer
// spends it), bearer budget (read; a valid token over its limit spends it),
// bearer, the user's limit, the route. WHO asks comes from the verified token
// row and from nothing the caller sends. A token in the URL is never read. No
// cookie counts here and no CORS header is ever sent, so a web page can
// neither borrow a person's sign-in nor read an answer.

const RETRY_AFTER_SECONDS = 60
/** Room for the longest session check-in, notes included. */
export const API_BODY_MAX_BYTES = 256 * 1024
/** How many places a report names when an answer is off the contract. */
const MAX_REPORTED_PLACES = 5
/** RFC 6750 §2.1; the scheme's case does not matter (RFC 9110 §11.1). */
const BEARER = /^Bearer +(\S+)$/i

/** One sentence per code, for logs: nothing the caller sent, and no cause. */
const API_ERROR_MESSAGES: Readonly<Record<ApiErrorCode, string>> = Object.freeze({
  invalid_request: 'The request does not match the contract',
  unauthorized: 'Sign in again',
  not_found: 'Not found',
  method_not_allowed: 'Method not allowed',
  no_start_time: 'This event has no start time',
  plan_mismatch: 'The session plan has changed; load it again',
  session_check_in_exists: 'This session already has a session check-in',
  clock_ahead: 'The clock of this phone is ahead; set it right and check in again',
  already_exists: 'An event with this id is stored with other content',
  not_saved: 'The event could not be saved; send it with a new id',
  event_changed: 'The event was changed elsewhere; nothing was saved',
  event_fixed: 'This event is fixed; ask the person first',
  not_in_series: 'This event is not in a series',
  series_has_fixed: 'Another upcoming event of this series is fixed; nothing was saved',
  series_merged: 'This series was merged into another; nothing was saved',
  series_repeats_by_date: 'This series repeats by date, so it takes a new time but no other day',
  series_days_differ: 'The days of this series have their own times, so it takes no other day',
  series_past_midnight: 'The shift would take another day of this series past midnight',
  out_of_tokens: 'This person has no tokens left',
  turn_in_flight: 'Cy is still answering in this chat',
  turn_in_flight_elsewhere: 'Cy is still answering in another chat',
  already_answered: 'This message was answered; load the chat',
  already_stored: 'This message is stored; load the chat',
  website_only: 'This chat goes on on the website',
  unavailable: 'Cy is unavailable; try again shortly',
  payload_too_large: 'Request body too large',
  unsupported_media_type: 'Send application/json',
  too_many_requests: 'Too many requests',
  server_error: 'Something went wrong; try again',
})

const EXTRA_HEADERS: Partial<Record<ApiErrorCode, Readonly<Record<string, string>>>> = {
  unauthorized: { 'WWW-Authenticate': 'Bearer' },
  too_many_requests: { 'Retry-After': String(RETRY_AFTER_SECONDS) },
}

/** The one error answer of `/api/v1`. */
export function apiError(
  code: ApiErrorCode,
  message: string = API_ERROR_MESSAGES[code],
  headers: Readonly<Record<string, string>> = {},
): Response {
  const body: ApiError = { error: { code, message } }
  return Response.json(body, {
    status: API_ERROR_STATUS[code],
    headers: { ...NO_STORE_HEADERS, ...EXTRA_HEADERS[code], ...headers },
  })
}

/** Why a core refuses, by its code; `event` where the contract has the answer carry it. */
export interface ApiRefusal {
  readonly refusal: ApiErrorCode
  readonly event?: ApiEvent
}

/** A core's refusal as this API's answer; its event as the contract parses it. */
export function refusalResponse({ refusal, event }: ApiRefusal): Response {
  if (event === undefined) return apiError(refusal)
  const parsed = eventSchema.safeParse(event)
  if (!parsed.success) {
    reportOffContract(refusal, parsed.error)
    return apiError('server_error')
  }
  const body: ApiError = {
    error: { code: refusal, message: API_ERROR_MESSAGES[refusal] },
    event: parsed.data,
  }
  return Response.json(body, { status: API_ERROR_STATUS[refusal], headers: NO_STORE_HEADERS })
}

function apiData(data: unknown): Response {
  return Response.json(data, { headers: NO_STORE_HEADERS })
}

/** `invalid_request`, naming where the first fault is and what was expected there. */
export function invalidRequest(error: z.ZodError): Response {
  const [issue] = error.issues
  return apiError('invalid_request', `${issue!.path.join('.') || 'request'}: ${issue!.message}`)
}

/**
 * The live token the request carries, or the answer that refuses it. Missing,
 * unknown, expired and revoked tokens, and any token that is not the phone
 * app's own, all get the same 401, so an answer never says which. Only a failed bearer spends the caller
 * IP's budget, so people behind one address cannot lock each other out.
 */
async function authenticate(req: Request): Promise<AccessTokenRecord | Response> {
  const token = BEARER.exec(req.headers.get('authorization') ?? '')?.[1]
  if (token === undefined) return apiError('unauthorized')
  const ip = clientIp(req)
  if ((await apiIpPeek(ip)) !== 'ok') return apiError('too_many_requests')
  if ((await apiBearerPeek(token)) !== 'ok') return apiError('too_many_requests')

  const record = await verifyClientToken(token, APP_ACCESS)
  if (record === null) {
    await apiIpSpend(ip)
    return apiError('unauthorized')
  }
  if ((await apiReadLimit(record.userId)) !== 'ok') {
    await apiBearerSpend(token)
    return apiError('too_many_requests')
  }
  return record
}

/**
 * Runs `handle` for the person the request's bearer token names. A throw
 * anywhere (a store fault is not a bad token) is reported with nothing of the
 * query, and answers `server_error`.
 */
export async function serveApi(
  req: Request,
  handle: (userId: string) => Promise<Response>,
): Promise<Response> {
  try {
    const caller = await authenticate(req)
    if (caller instanceof Response) return caller
    after(() =>
      touchGrant(caller.grantId).catch((error: unknown) =>
        reportRedacted(error, 'grant stamp', 'API'),
      ),
    )
    return await handle(caller.userId)
  } catch (error) {
    reportRedacted(error, 'request', 'API')
    return apiError('server_error')
  }
}

/** What a route's answer is held to: its entry in `API_ROUTES`. */
export interface AnsweringRoute<Answer> extends Pick<ApiRoute, 'method' | 'path'> {
  readonly response: z.ZodType<Answer>
}
/** A read's entry in `API_ROUTES`; one without a `query` takes no parameter. */
export interface QueryRoute<Query, Answer> extends AnsweringRoute<Answer> {
  readonly query?: z.ZodType<Query>
}

/**
 * Reports an answer that is off the contract by its route, or its code, and the fields at
 * fault: never a value, nor Zod's message, which can hold one.
 */
function reportOffContract(answerOf: string, error: z.ZodError): void {
  const places = new Set(error.issues.map(({ path }) => path.join('.') || 'answer'))
  const named = [...places].slice(0, MAX_REPORTED_PLACES).join(', ')
  reportError(new Error(`API answer of ${answerOf} is off the contract at ${named}`))
}

/**
 * A read core's answer as this API's: its data as the contract parses it, so a
 * field the contract does not name is never sent; `not_found`; or a fault. Data
 * off the contract is one too, and nothing of it is sent.
 */
function readResponse<Answer>(
  route: AnsweringRoute<Answer>,
  result: ReadResult<Answer> | ApiRefusal,
): Response {
  if ('refusal' in result) return refusalResponse(result)
  if ('error' in result) {
    return apiError(result.error === NOT_FOUND ? 'not_found' : 'server_error')
  }
  const answer = route.response.safeParse(result.data)
  if (answer.success) return apiData(answer.data)
  reportOffContract(`${route.method} ${route.path}`, answer.error)
  return apiError('server_error')
}

/**
 * The answer of a write that ran. Data off the contract is reported and sent as
 * it is: an error here would have the app send a stored write again.
 */
export function writtenResponse<Answer>(route: AnsweringRoute<Answer>, data: Answer): Response {
  const answer = route.response.safeParse(data)
  if (answer.success) return apiData(answer.data)
  reportOffContract(`${route.method} ${route.path}`, answer.error)
  return apiData(data)
}

/** The query of a route that takes no parameter. */
export const noQuerySchema = z.strictObject({})

/**
 * The request's query, held to `schema`. A parameter given more than once is a
 * list there, so it is refused as one that is not text.
 */
function parseQuery<Query>(req: Request, schema: z.ZodType<Query>): z.ZodSafeParseResult<Query> {
  const { searchParams } = new URL(req.url)
  const given = [...new Set(searchParams.keys())].map((name) => {
    const [value, ...more] = searchParams.getAll(name)
    return [name, more.length === 0 ? value : [value, ...more]]
  })
  return schema.safeParse(Object.fromEntries(given))
}

/** `serveApi` for a read: `read` gets the query, and answers data, both parsed by the contract. */
export function serveQuery<Query, Answer>(
  req: Request,
  route: QueryRoute<Query, Answer>,
  read: (userId: string, query: Query) => Promise<ReadResult<Answer> | ApiRefusal>,
): Promise<Response> {
  // A route without a query leaves `Query` unknown, which `{}` is.
  const schema = route.query ?? (noQuerySchema as z.ZodType<unknown> as z.ZodType<Query>)
  return serveApi(req, async (userId) => {
    const query = parseQuery(req, schema)
    if (!query.success) return invalidRequest(query.error)
    return readResponse(route, await read(userId, query.data))
  })
}

/** The parsed JSON, or undefined (which no JSON text parses to) when it is not JSON. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * `serveApi` for a write with a JSON body and no query: `write` gets the body
 * parsed by the contract. The user's write limit counts on top of the one every request
 * counts against, then `limit`, a route's own; the body is read only once all let it through.
 */
export function serveWrite<Body>(
  req: Request,
  schema: z.ZodType<Body>,
  write: (userId: string, body: Body) => Promise<Response>,
  limit?: (userId: string) => Promise<RateLimitOutcome>,
): Promise<Response> {
  return serveApi(req, async (userId) => {
    if ((await apiWriteLimit(userId)) !== 'ok') return apiError('too_many_requests')
    const allowed = (await limit?.(userId)) ?? 'ok'
    if (allowed !== 'ok') {
      return apiError(allowed === 'limited' ? 'too_many_requests' : 'unavailable')
    }
    const query = parseQuery(req, noQuerySchema)
    if (!query.success) return invalidRequest(query.error)
    if (!hasContentType(req, JSON_CONTENT_TYPE)) return apiError('unsupported_media_type')
    const text = await readCappedText(req, API_BODY_MAX_BYTES)
    if (text === null) return apiError('payload_too_large')
    const body = schema.safeParse(parsedJson(text))
    if (!body.success) return invalidRequest(body.error)
    return write(userId, body.data)
  })
}

/**
 * `serveApi` for a write that says all it has to in its query, and has no body:
 * a DELETE's is dropped by some clients and proxies. On the user's write limit.
 */
export function serveQueryWrite<Query>(
  req: Request,
  schema: z.ZodType<Query>,
  write: (userId: string, query: Query) => Promise<Response>,
): Promise<Response> {
  return serveApi(req, async (userId) => {
    if ((await apiWriteLimit(userId)) !== 'ok') return apiError('too_many_requests')
    const query = parseQuery(req, schema)
    return query.success ? write(userId, query.data) : invalidRequest(query.error)
  })
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const
type Method = (typeof METHODS)[number]

/**
 * The route handlers for every method but `allowed`, each a 405 in the error
 * shape. OPTIONS is one of them, so Next never answers a preflight itself.
 */
export function refuseAllBut<Allowed extends Method>(
  ...allowed: readonly Allowed[]
): Readonly<Record<Exclude<Method, Allowed>, () => Response>> {
  const refuse = (): Response =>
    apiError('method_not_allowed', undefined, { Allow: allowed.join(', ') })
  const refused = METHODS.filter((method) => !(allowed as readonly Method[]).includes(method))
  return Object.fromEntries(refused.map((method) => [method, refuse])) as Record<
    Exclude<Method, Allowed>,
    () => Response
  >
}
