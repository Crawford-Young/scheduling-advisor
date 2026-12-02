import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'
import {
  CLIENT_ERROR_BODY_MAX_BYTES,
  clientErrorReportSchema,
  type ClientErrorReport,
} from '@/lib/schemas/client-error'

const HTTP_NO_CONTENT = 204
const HTTP_BAD_REQUEST = 400
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_TOO_MANY_REQUESTS = 429

/**
 * Public by design: a browser error on `/`, `/login` or the policy pages
 * happens to a signed-out visitor, so `src/proxy.ts` lets this path through.
 * Signed-in callers are rate-limited by user id, everyone else by client IP.
 */
function rateLimitKey(req: NextRequest, userId: string | undefined): string {
  if (userId) return `client-errors:user:${userId}`
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  return `client-errors:ip:${ip}`
}

function toError(report: ClientErrorReport): Error {
  const error = new Error(report.message)
  error.name = 'BrowserError'
  const location = report.source
    ? ` (${report.source}:${report.line ?? 0}:${report.column ?? 0})`
    : ''
  const header = `BrowserError [${report.kind}] on ${report.page}${location}: ${report.message}`
  // The browser's own frames follow the header, so the logged stack points at client code.
  error.stack = report.stack ? `${header}\n${report.stack}` : header
  return error
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const declaredLength = Number(req.headers.get('content-length') ?? 0)
  if (declaredLength > CLIENT_ERROR_BODY_MAX_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: HTTP_PAYLOAD_TOO_LARGE })
  }

  const session = await auth()
  const { success } = await ratelimit.limit(rateLimitKey(req, session?.user?.id))
  if (!success) {
    return NextResponse.json({ error: 'Too many requests' }, { status: HTTP_TOO_MANY_REQUESTS })
  }

  const raw = await req.text()
  if (raw.length > CLIENT_ERROR_BODY_MAX_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: HTTP_PAYLOAD_TOO_LARGE })
  }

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
