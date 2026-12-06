import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import {
  CLIENT_ERROR_BODY_MAX_BYTES,
  clientErrorReportSchema,
  type ClientErrorReport,
} from '@/lib/schemas/client-error'

const HTTP_NO_CONTENT = 204
const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415
const HTTP_TOO_MANY_REQUESTS = 429

const STACK_LINE_PREFIX = '    | '

const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i

/**
 * The rate-limit key. Never the LEFTMOST `x-forwarded-for` entry: behind
 * Google's front end the client's own value is kept and the real address is
 * appended, so the leftmost entry is attacker-chosen. `x-vercel-forwarded-for`
 * is trusted ONLY on Vercel (`VERCEL=1`), whose edge sets it; anywhere else it
 * is an ordinary client-sent header. Off Vercel the RIGHTMOST entry is the one
 * the platform appended. If a load balancer appends its own address after the
 * client's, that entry is shared by every visitor, so the per-IP bucket becomes
 * one site-wide bucket: confirm the App Hosting header layout at cutover.
 */
function clientIp(req: NextRequest): string {
  if (process.env.VERCEL === '1') {
    const vercel = req.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
    if (vercel) return vercel
  }
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return forwarded || 'unknown'
}

/**
 * Strip control characters (C0, DEL, C1 including NEL), the Unicode line and
 * paragraph separators, and bidi overrides/isolates, so a field can never forge
 * a log line or reorder how it renders.
 */
const UNSAFE_LOG_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g

function oneLine(value: string): string {
  return value.replace(UNSAFE_LOG_CHARS, ' ')
}

/**
 * Next's digests are hash digits and short codes. Anything else (spaces and
 * brackets included) becomes `_`, so a digest can never close its own
 * `[digest …]` bracket and pass text off as the message.
 */
const UNSAFE_DIGEST_CHARS = /[^A-Za-z0-9_@;:./+=-]/g

function digestForLog(value: string): string {
  return value.replace(UNSAFE_DIGEST_CHARS, '_')
}

/**
 * The log entry as TEXT, never an Error object: Next's server patches how a
 * logged Error is printed and keeps only its name, message and the frames it
 * can parse, which drops this header (kind, page, location, digest) and every
 * guttered browser frame. A string is printed as written.
 */
function toLogText(report: ClientErrorReport): string {
  const location = report.source
    ? ` (${oneLine(report.source)}:${report.line ?? 0}:${report.column ?? 0})`
    : ''
  // Next's digest names the server log entry for an error thrown during server rendering.
  const digest = report.digest ? ` [digest ${digestForLog(report.digest)}]` : ''
  const header = `BrowserError [${report.kind}] on ${oneLine(report.page)}${location}${digest}: ${oneLine(report.message)}`
  // The browser's frames follow, each line prefixed so none can pass for a server frame.
  const frames = report.stack
    ?.split(/\r?\n/)
    .map((line) => `${STACK_LINE_PREFIX}${oneLine(line)}`)
    .join('\n')
  return frames ? `${header}\n${frames}` : header
}

function tooLarge(): NextResponse {
  return NextResponse.json({ error: 'Payload too large' }, { status: HTTP_PAYLOAD_TOO_LARGE })
}

/**
 * Public by design: a browser error on `/`, `/login` or the policy pages
 * happens to a signed-out visitor, so `src/proxy.ts` lets this path through.
 * No session lookup: every caller is limited by IP, before any other work.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  // A cross-site page can send a no-preflight POST; only the app's own pages may report.
  const fetchSite = req.headers.get('sec-fetch-site')
  if (fetchSite && fetchSite !== 'same-origin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: HTTP_FORBIDDEN })
  }
  // application/json is not a CORS-simple type, so requiring it forces a preflight cross-site.
  if (!JSON_CONTENT_TYPE.test(req.headers.get('content-type') ?? '')) {
    return NextResponse.json(
      { error: 'Unsupported media type' },
      { status: HTTP_UNSUPPORTED_MEDIA_TYPE },
    )
  }
  if (Number(req.headers.get('content-length') ?? 0) > CLIENT_ERROR_BODY_MAX_BYTES) {
    return tooLarge()
  }

  const limit = await checkRateLimit(`client-errors:ip:${clientIp(req)}`)
  if (limit === 'limited') {
    return NextResponse.json({ error: 'Too many requests' }, { status: HTTP_TOO_MANY_REQUESTS })
  }

  const raw = await req.text()
  if (new TextEncoder().encode(raw).byteLength > CLIENT_ERROR_BODY_MAX_BYTES) return tooLarge()

  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: HTTP_BAD_REQUEST })
  }

  const parsed = clientErrorReportSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: z.flattenError(parsed.error) }, { status: HTTP_BAD_REQUEST })
  }

  reportError(toLogText(parsed.data))
  return new NextResponse(null, { status: HTTP_NO_CONTENT })
}
