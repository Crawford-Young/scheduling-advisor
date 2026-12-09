import type { RateLimitOutcome } from '@/lib/rate-limit-guard'

// The HTTP plumbing the OAuth endpoints share (design §2.4, §10,
// docs/agents/mcp-oauth.md). A plain server-only module. Every answer that
// can carry a credential or its absence is `no-store`.

/** Design §2.2/§2.4: no OAuth request body is larger. */
export const OAUTH_BODY_MAX_BYTES = 8 * 1024

export const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded'
export const JSON_CONTENT_TYPE = 'application/json'

const HTTP_BAD_REQUEST = 400
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVICE_UNAVAILABLE = 503
const RETRY_AFTER_SECONDS = 60

export const NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
})

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unsupported_grant_type'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'slow_down'
  | 'temporarily_unavailable'
  | 'server_error'

/** An RFC 6749 §5.2 error body, never cached. */
export function oauthError(
  error: OAuthErrorCode,
  status: number = HTTP_BAD_REQUEST,
  description?: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return Response.json(
    { error, ...(description !== undefined && { error_description: description }) },
    { status, headers: { ...NO_STORE_HEADERS, ...headers } },
  )
}

/** The answer for a rate-limit outcome other than `ok`. */
export function limitResponse(outcome: Exclude<RateLimitOutcome, 'ok'>): Response {
  const retry = { 'Retry-After': String(RETRY_AFTER_SECONDS) }
  return outcome === 'limited'
    ? oauthError('slow_down', HTTP_TOO_MANY_REQUESTS, undefined, retry)
    : oauthError('temporarily_unavailable', HTTP_SERVICE_UNAVAILABLE, undefined, retry)
}

export function methodNotAllowed(allow: string): Response {
  return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED, headers: { Allow: allow } })
}

/** Any query string at all, even a bare `?`: credentials never travel in a URL. */
export function hasQuery(req: Request): boolean {
  return req.url.includes('?')
}

/** The request's media type is `mediaType`, parameters (charset) allowed. */
export function hasContentType(req: Request, mediaType: string): boolean {
  const type = req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  return type === mediaType
}

/**
 * The body as text, or null once it is larger than `maxBytes`: refused on a
 * declared Content-Length before reading, else counted while it streams and
 * cancelled at the cap, so an oversized body is never held in memory.
 */
export async function readCappedText(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null
  if (req.body === null) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * A form body as one value per name, or null when any name repeats (RFC 6749
 * §3.2). An empty value counts as omitted (RFC 6749 §3.1).
 */
export function singleValuedParams(body: string): Map<string, string> | null {
  const params = new Map<string, string>()
  const seen = new Set<string>()
  for (const [name, value] of new URLSearchParams(body)) {
    if (seen.has(name)) return null
    seen.add(name)
    if (value !== '') params.set(name, value)
  }
  return params
}

/**
 * A form-encoded OAuth request's parameters, or the error to answer: any
 * query string (credentials never travel in a URL), another content type, a
 * body over 8 KiB (413) or a repeated parameter are all `invalid_request`.
 */
export async function readForm(req: Request): Promise<ReadonlyMap<string, string> | Response> {
  if (hasQuery(req)) {
    return oauthError('invalid_request', undefined, 'Parameters go in the form body, never the URL')
  }
  if (!hasContentType(req, FORM_CONTENT_TYPE)) {
    return oauthError('invalid_request', undefined, `Expected ${FORM_CONTENT_TYPE}`)
  }
  const text = await readCappedText(req, OAUTH_BODY_MAX_BYTES)
  if (text === null) return oauthError('invalid_request', HTTP_PAYLOAD_TOO_LARGE)
  return (
    singleValuedParams(text) ?? oauthError('invalid_request', undefined, 'A parameter was repeated')
  )
}
