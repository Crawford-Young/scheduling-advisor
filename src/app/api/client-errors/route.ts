import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ratelimit } from '@/lib/redis'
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

/**
 * The rate-limit key. Never the LEFTMOST `x-forwarded-for` entry: behind
 * Google's front end the client's own value is kept and the real address is
 * appended, so the leftmost entry is attacker-chosen. Vercel sets
 * `x-vercel-forwarded-for` itself. Elsewhere the RIGHTMOST entry was added by
 * the platform; at worst it is a shared proxy address, which coarsens the
 * bucket (fails closed) rather than letting a caller mint fresh ones.
 */
function clientIp(req: NextRequest): string {
  const vercel = req.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
  if (vercel) return vercel
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()
  return forwarded || 'unknown'
}

/** Strip CR/LF and other control characters so a field can never forge a log line. */
function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ')
}

function toError(report: ClientErrorReport): Error {
  const message = oneLine(report.message)
  const error = new Error(message)
  error.name = 'BrowserError'
  const location = report.source
    ? ` (${oneLine(report.source)}:${report.line ?? 0}:${report.column ?? 0})`
    : ''
  const header = `BrowserError [${report.kind}] on ${oneLine(report.page)}${location}: ${message}`
  // The browser's frames follow, each line prefixed so none can pass for a server frame.
  const frames = report.stack
    ?.split(/\r?\n/)
    .map((line) => `${STACK_LINE_PREFIX}${oneLine(line)}`)
    .join('\n')
  error.stack = frames ? `${header}\n${frames}` : header
  return error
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
  if (!req.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json(
      { error: 'Unsupported media type' },
      { status: HTTP_UNSUPPORTED_MEDIA_TYPE },
    )
  }
  if (Number(req.headers.get('content-length') ?? 0) > CLIENT_ERROR_BODY_MAX_BYTES) {
    return tooLarge()
  }

  const { success } = await ratelimit.limit(`client-errors:ip:${clientIp(req)}`)
  if (!success) {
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

  reportError(toError(parsed.data))
  return new NextResponse(null, { status: HTTP_NO_CONTENT })
}
