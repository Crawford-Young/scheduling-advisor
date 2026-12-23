import { NextResponse, type NextRequest } from 'next/server'
import { auth } from '@/auth'
import { env } from '@/env'
import { CONNECT_PARAM, outlookConnectValue, type OutlookConnectRefusal } from '@/lib/connections'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { outlookErrorFields } from '@/lib/outlook-error'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { reportError } from '@/lib/report-error'
import {
  CONNECT_COOKIE_OPTIONS,
  connectCookieName,
  connectKey,
  openConnect,
} from '@/server/connections/connect-cookie'
import { saveConnection } from '@/server/connections/store'
import { OUTLOOK_SCOPES, outlookCredentials } from '@/server/outlook/config'
import { connectRefusalOf, exchangeCode } from '@/server/outlook/oauth'

// GET /api/connect/outlook/callback (cybond-specs#62): where Microsoft sends the
// browser back after a calendar consent, under the rules of Google's callback:
// the answer counts only against the signed cookie the same person's connect
// wrote, which every answer from here clears. The proxy answers a signed-out
// request before it gets here, and that cookie expires on its own. It connects a
// calendar and never signs anyone in. While Outlook is off there is nothing here.

const PROVIDER = 'outlook'
const COOKIE = connectCookieName(PROVIDER)
const MS_PER_SECOND = 1000
const HTTP_UNAUTHORIZED = 401
const HTTP_NOT_FOUND = 404
const HTTP_SEE_OTHER = 303

/** Every answer goes out through here: the cookie was for this one request. */
function cleared(response: NextResponse): NextResponse {
  response.cookies.set(COOKIE, '', { ...CONNECT_COOKIE_OPTIONS, maxAge: 0 })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

/** Absolute on our own origin, so a path can never name another host. */
const backTo = (path: string): NextResponse =>
  cleared(NextResponse.redirect(new URL(path, env.NEXT_PUBLIC_APP_URL), HTTP_SEE_OTHER))

const error = (message: string, status: number): NextResponse =>
  cleared(NextResponse.json({ error: message }, { status }))

const notThere = (): NextResponse => error('Not found', HTTP_NOT_FOUND)

const refuse = (reason: OutlookConnectRefusal): NextResponse =>
  backTo(`/settings?${CONNECT_PARAM}=${outlookConnectValue(reason)}#integrations`)

/**
 * Anything that throws is reported and answers as a failed connect, or as not
 * there while Outlook is off, so the cookie goes then too.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  let userId: string | undefined
  try {
    userId = (await auth())?.user?.id
    if (!userId) return error('Unauthorized', HTTP_UNAUTHORIZED)
    return await connect(request, userId)
  } catch (err) {
    logger.error(
      { userId, errorName: errorName(err), ...outlookErrorFields(err) },
      'Outlook connect failed',
    )
    reportError(err)
    return outlookCredentials() === null ? notThere() : refuse('failed')
  }
}

async function connect(request: NextRequest, userId: string): Promise<NextResponse> {
  const credentials = outlookCredentials()
  if (credentials === null) return notThere()
  if ((await checkRateLimit(userId)) === 'limited') return refuse('failed')

  const now = new Date()
  const params = request.nextUrl.searchParams
  const ticket = openConnect(request.cookies.get(COOKIE)?.value, {
    provider: PROVIDER,
    key: connectKey(env.AUTH_SECRET, PROVIDER),
    nowSeconds: Math.floor(now.getTime() / MS_PER_SECOND),
    userId,
    state: params.get('state'),
  })
  if (ticket === null) return refuse('expired')
  const code = params.get('code')
  if (code === null) {
    return refuse(connectRefusalOf(params.get('error') ?? '', params.get('error_description')))
  }

  const result = await exchangeCode({ credentials, code, ticket, now })
  if (result.kind === 'refused') return refuse(result.reason)
  // Imported calendars belong to the connected account, so another one never takes its place.
  const saved = await saveConnection(
    {
      userId,
      provider: PROVIDER,
      providerAccountId: result.account.id,
      ...result.tokens,
      scopes: OUTLOOK_SCOPES.join(' '),
    },
    { replaceAccount: false },
  )
  return saved ? backTo(ticket.returnTo) : refuse('other-account')
}
